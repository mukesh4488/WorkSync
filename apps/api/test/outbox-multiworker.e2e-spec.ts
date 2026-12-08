import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { QueueConnection } from '../src/queue/queue-connection';
import { QueueConfig } from '../src/queue/queue.config';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, World } from './project-helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => Promise<boolean> | boolean, ms = 60_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error('timed out waiting');
};

const PG_LOG = '/var/log/postgresql/postgresql-16-main.log';
interface LogRow {
  seq: bigint;
  message: string;
  worker: string;
  ev: string;
  at: Date;
}

/**
 * Several real worker processes against the same PostgreSQL and Redis (ADR-040): simultaneous
 * claims, lease renewals under load, a worker killed and a worker frozen while others are active.
 * The workers are `fixtures/outbox-worker-process.ts`; what a handler does is written to the table
 * `mw_log` (created here, test database only), so the tests can check what really ran, when, and
 * how often. "Effect" is one row per run that reached the end of its work.
 */
describe('Outbox with several worker processes (e2e, real PostgreSQL and Redis)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let dispatcher: OutboxDispatcher;
  let config: QueueConfig;
  let conn: QueueConnection;
  let children: { child: ChildProcess; name: string }[] = [];
  let pgLogOffset = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    dispatcher = app.get(OutboxDispatcher);
    config = app.get(QueueConfig);
    conn = app.get(QueueConnection);
    await prisma.$executeRawUnsafe('DROP TABLE IF EXISTS "mw_log"');
    await prisma.$executeRawUnsafe(
      `CREATE TABLE "mw_log" ("seq" bigserial PRIMARY KEY, "message" text NOT NULL, "worker" text NOT NULL,
        "ev" text NOT NULL, "at" timestamptz NOT NULL DEFAULT clock_timestamp())`,
    );
    if (existsSync(PG_LOG)) pgLogOffset = statSync(PG_LOG).size;
  });
  afterAll(async () => {
    dispatcher.stop();
    killAll();
    await prisma.$executeRawUnsafe('DROP TABLE IF EXISTS "mw_log"');
    await conn.queue.obliterate({ force: true });
    await app.close();
  });
  const killAll = () => {
    for (const { child } of children) {
      try {
        if (child.pid) {
          process.kill(-child.pid, 'SIGCONT');
          process.kill(-child.pid, 'SIGKILL');
        }
      } catch {
        /* already gone */
      }
    }
    children = [];
  };
  beforeEach(async () => {
    killAll();
    dispatcher.stop();
    await prisma.outboxEvent.deleteMany();
    await prisma.$executeRawUnsafe('TRUNCATE "mw_log"');
    await conn.queue.obliterate({ force: true });
    config.attempts = 3;
    config.backoffMs = 20;
    config.pollMs = 20;
    config.recoverAfterMs = 0;
    config.recoverEveryMs = 50;
    config.leaseMs = 2000;
  });
  afterEach(() => killAll());

  /** Starts a worker process; resolves when it printed READY. Keeps its output for the checks. */
  async function startWorker(
    name: string,
    mode: 'work' | 'claim-race',
    extra: Record<string, string> = {},
  ) {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'test/fixtures/outbox-worker-process.ts', mode],
      {
        cwd: resolve(__dirname, '..'),
        env: {
          ...process.env,
          LOG_LEVEL: 'silent',
          NAME: name,
          LEASE_MS: '2000',
          LOCK_MS: '1500',
          STALLED_MS: '500',
          WORK_MS: '100',
          ...extra,
        },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push({ child, name });
    let out = '';
    let err = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr!.on('data', (d: Buffer) => (err += d.toString()));
    const handle = {
      name,
      out: () => out,
      err: () => err,
      signal: (s: NodeJS.Signals) => process.kill(-child.pid!, s),
      waitFor: (text: string) =>
        until(() => out.includes(text) || /Error/.test(err), 60_000).then(() => {
          if (!out.includes(text)) throw new Error(`worker ${name} failed: ${err.slice(0, 400)}`);
        }),
    };
    await handle.waitFor('READY');
    return handle;
  }
  type Worker = Awaited<ReturnType<typeof startWorker>>;

  async function addMessages(n: number) {
    const rows = await prisma.outboxEvent.createManyAndReturn({
      data: Array.from({ length: n }, (_, i) => ({
        organizationId: w.org.id,
        type: 'test.event',
        payload: { i },
        dedupeKey: `mw:${Date.now()}:${i}:${Math.random()}`,
      })),
    });
    return rows.map((r) => r.id);
  }
  const rowOf = (id: string) => prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
  const allRows = () => prisma.outboxEvent.findMany({ orderBy: { createdAt: 'asc' } });
  const logOf = async (): Promise<Map<string, LogRow[]>> => {
    const rows = await prisma.$queryRaw<LogRow[]>`SELECT * FROM "mw_log" ORDER BY "seq"`;
    const by = new Map<string, LogRow[]>();
    for (const r of rows) by.set(r.message, [...(by.get(r.message) ?? []), r]);
    return by;
  };
  const count = (rows: LogRow[] | undefined, ev: string) =>
    (rows ?? []).filter((r) => r.ev === ev).length;
  const allCompleted = async (n: number) =>
    (await prisma.outboxEvent.count({ where: { status: 'COMPLETED' } })) === n;
  const noErrors = (workers: Worker[]) => {
    for (const x of workers) expect(x.err()).not.toMatch(/deadlock|Error|ERROR/i);
  };

  describe('simultaneous claims', () => {
    let lastRefusals = 0;
    async function race(ids: string[], procs: number) {
      const file = join(tmpdir(), `race-${process.pid}-${Date.now()}.json`);
      writeFileSync(file, JSON.stringify(ids));
      const go = `${file}.go`;
      const workers = await Promise.all(
        Array.from({ length: procs }, (_, i) =>
          startWorker(`r${i}`, 'claim-race', {
            RACE_IDS_FILE: file,
            RACE_GO_FILE: go,
            LEASE_MS: '600000', // long on purpose: the test expires the leases itself, never the clock
          }),
        ),
      );
      writeFileSync(go, String(Date.now() + 300)); // all processes are ready: start them together
      await Promise.all(workers.map((x) => x.waitFor('DONE')));
      const wins = workers.flatMap((x) =>
        [...x.out().matchAll(/WON (\S+)/g)].map((m) => ({ id: m[1]!, by: x.name })),
      );
      lastRefusals = workers.reduce((n, x) => n + [...x.out().matchAll(/LOST (\S+)/g)].length, 0);
      noErrors(workers);
      return wins;
    }

    it('three processes race for the same 150 messages: exactly one wins each; a live lease cannot be taken; an expired one is taken by exactly one', async () => {
      const ids = await addMessages(150);
      await prisma.outboxEvent.updateMany({
        data: { status: 'DISPATCHED', dispatchedAt: new Date() },
      });

      const first = await race(ids, 3);
      expect(first).toHaveLength(150);
      expect(new Set(first.map((x) => x.id)).size).toBe(150); // nobody won twice, nothing unclaimed
      // Every one of the 3 processes tried every one of the 150 messages at the same time slot: 150
      // claims succeeded and the other 300 were refused. (How the 150 wins are split between the
      // processes is up to the scheduler and is NOT asserted: under load one process can win them
      // all, which is still correct.)
      expect(lastRefusals).toBe(300);
      console.info(
        'claim race: wins per process',
        JSON.stringify(
          first.reduce<Record<string, number>>(
            (acc, x) => ({ ...acc, [x.by]: (acc[x.by] ?? 0) + 1 }),
            {},
          ),
        ),
      );
      let rows = await allRows();
      expect(rows.every((r) => r.status === 'PROCESSING' && r.attempts === 1)).toBe(true);
      for (const r of rows) {
        expect(first.find((x) => x.id === r.id)).toBeDefined();
        expect(r.lockedBy).not.toBeNull();
      }

      // every lease is live: a second race must produce no winner at all
      expect(await race(ids, 3)).toHaveLength(0);
      expect(lastRefusals).toBe(450); // all 3 x 150 attempts refused: every lease is live
      expect((await allRows()).every((r) => r.attempts === 1)).toBe(true);

      // every lease has run out (their owners "died"): again exactly one winner per message
      await prisma.$executeRaw`UPDATE "outbox_events" SET "leaseUntil" = now() - interval '1 second'`;
      const third = await race(ids, 3);
      expect(third).toHaveLength(150);
      expect(lastRefusals).toBe(300);
      expect(new Set(third.map((x) => x.id)).size).toBe(150);
      rows = await allRows();
      expect(rows.every((r) => r.status === 'PROCESSING' && r.attempts === 2)).toBe(true);
    }, 120_000);
  });

  describe('a shared backlog with lease renewals', () => {
    it('three workers drain 60 messages whose work outlasts the lease: each runs once, no lease is lost, nothing stays PROCESSING', async () => {
      const ids = await addMessages(60);
      const workers = await Promise.all(
        ['A', 'B', 'C'].map((n) => startWorker(n, 'work', { WORK_MS: '2500' })),
      );
      dispatcher.startBackground();
      let expired = 0;
      let maxParallel = 0;
      const sampler = setInterval(() => {
        void (async () => {
          const [row] = await prisma.$queryRaw<{ n: bigint; e: bigint }[]>`
            SELECT count(*) AS n, count(*) FILTER (WHERE "leaseUntil" < now()) AS e
            FROM "outbox_events" WHERE "status" = 'PROCESSING'`;
          maxParallel = Math.max(maxParallel, Number(row!.n));
          expired += Number(row!.e);
        })().catch(() => undefined);
      }, 100);
      try {
        await until(() => allCompleted(60), 120_000);
      } finally {
        clearInterval(sampler);
      }
      const by = await logOf();
      for (const id of ids) {
        expect(count(by.get(id), 'start')).toBe(1);
        expect(count(by.get(id), 'effect')).toBe(1); // no duplicate effect
        expect(count(by.get(id), 'end')).toBe(1);
        expect(await rowOf(id)).toMatchObject({ status: 'COMPLETED', attempts: 1, lockedBy: null });
      }
      const workersUsed = new Set([...by.values()].flat().map((r) => r.worker));
      expect(workersUsed.size).toBe(3);
      expect(maxParallel).toBeGreaterThan(5); // more than one process's own concurrency (5)
      expect(expired).toBe(0); // renewals kept every lease alive for the whole 2.5 s (lease 2 s)
      expect(await prisma.outboxEvent.count({ where: { status: { not: 'COMPLETED' } } })).toBe(0);
      noErrors(workers);
    }, 180_000);
  });

  describe('worker termination while another is active', () => {
    it('one of three workers is killed mid-handler: its messages are finished by the others, once each', async () => {
      const ids = await addMessages(45);
      const [A, B, C] = await Promise.all(
        ['A', 'B', 'C'].map((n) => startWorker(n, 'work', { WORK_MS: '1200' })),
      );
      dispatcher.startBackground();
      // wait until B is in the middle of a handler (started, effect not yet made)
      await until(async () => {
        const rows = await prisma.$queryRaw<{ message: string }[]>`
          SELECT s."message" FROM "mw_log" s
          WHERE s."worker" = 'B' AND s."ev" = 'start' AND s."at" > clock_timestamp() - interval '500 ms'
            AND NOT EXISTS (SELECT 1 FROM "mw_log" e WHERE e."message" = s."message" AND e."ev" = 'effect')`;
        return rows.length > 0;
      });
      // the messages B is running at this moment (started, no effect yet), read before the kill so
      // that a slow machine cannot let their leases run out first
      const startedByB = (
        await prisma.$queryRaw<{ message: string }[]>`
          SELECT s."message" FROM "mw_log" s
          WHERE s."worker" = 'B' AND s."ev" = 'start'
            AND NOT EXISTS (SELECT 1 FROM "mw_log" e WHERE e."message" = s."message" AND e."ev" = 'effect')`
      ).map((r) => r.message);
      expect(startedByB.length).toBeGreaterThan(0);
      const killedAt = new Date();
      B!.signal('SIGKILL');

      await until(() => allCompleted(45), 120_000);
      const by = await logOf();
      for (const id of ids) {
        expect(count(by.get(id), 'effect')).toBe(1); // exactly one effect per message
        expect(count(by.get(id), 'end')).toBe(1);
      }
      for (const id of startedByB) {
        const row = await rowOf(id);
        expect(row.attempts).toBe(2); // claimed by B, claimed again after the lease ran out
        const starts = (by.get(id) ?? []).filter((r) => r.ev === 'start');
        expect(starts.at(-1)!.worker).not.toBe('B');
        // never two runs at once: the run that finished started after the kill
        expect(starts.at(-1)!.at.getTime()).toBeGreaterThan(killedAt.getTime());
      }
      // any other message that needed a second claim was one B had claimed in the database but
      // not yet logged (at most its concurrency of 5, and none of its work ever finished)
      const reclaimed = (await prisma.outboxEvent.findMany({ where: { attempts: { gt: 1 } } })).map(
        (r) => r.id,
      );
      const unlogged = reclaimed.filter((id) => !startedByB.includes(id));
      expect(unlogged.length).toBeLessThanOrEqual(5);
      for (const id of reclaimed) {
        expect((await rowOf(id)).attempts).toBe(2);
        expect((by.get(id) ?? []).some((r) => r.ev === 'effect' && r.worker === 'B')).toBe(false);
      }
      expect(await prisma.outboxEvent.count({ where: { status: { not: 'COMPLETED' } } })).toBe(0);
      noErrors([A!, C!]); // the killed one is expected to end abruptly
      expect(B!.err()).not.toMatch(/deadlock/i);
    }, 180_000);

    it('all workers killed, a new set started: the work is finished', async () => {
      const ids = await addMessages(20);
      const first = await Promise.all(
        ['A', 'B'].map((n) => startWorker(n, 'work', { WORK_MS: '1500' })),
      );
      dispatcher.startBackground();
      await until(
        async () => (await prisma.outboxEvent.count({ where: { status: 'PROCESSING' } })) > 3,
      );
      for (const x of first) x.signal('SIGKILL');
      const second = await Promise.all(
        ['C', 'D'].map((n) => startWorker(n, 'work', { WORK_MS: '100' })),
      );
      await until(() => allCompleted(20), 120_000);
      const by = await logOf();
      for (const id of ids) {
        expect(count(by.get(id), 'effect')).toBe(1);
        expect(count(by.get(id), 'end')).toBe(1);
      }
      noErrors(second);
    }, 180_000);
  });

  describe('a worker that freezes while another is active', () => {
    it('a live lease keeps others away; after it runs out another worker takes over once; the late original cannot undo the result', async () => {
      const [id] = await addMessages(1);
      const X = await startWorker('X', 'work', { WORK_MS: '3000' });
      dispatcher.startBackground();
      await until(async () => (await logOf()).get(id!)?.some((r) => r.worker === 'X') === true);
      const Y = await startWorker('Y', 'work', { WORK_MS: '300' });
      X.signal('SIGSTOP'); // the whole process stops: no heartbeat, no queue lock renewal
      const frozenAt = Date.now();
      await sleep(700); // well inside the 2 s lease
      expect(count((await logOf()).get(id!), 'start')).toBe(1); // Y did not take it
      expect((await rowOf(id!)).status).toBe('PROCESSING');

      await until(async () => (await rowOf(id!)).status === 'COMPLETED', 60_000);
      const done = await rowOf(id!);
      expect(done.attempts).toBe(2);
      expect(Date.now() - frozenAt).toBeGreaterThan(1500); // only after the lease had run out
      let by = await logOf();
      expect((by.get(id!) ?? []).filter((r) => r.ev === 'start').map((r) => r.worker)).toEqual([
        'X',
        'Y',
      ]);
      expect(count(by.get(id!), 'effect')).toBe(1); // so far: Y's

      X.signal('SIGCONT'); // the original wakes up and finishes its (now late) run
      await until(async () => count((await logOf()).get(id!), 'end') === 2, 30_000);
      by = await logOf();
      // the documented at-least-once case: it outlived its lease, so it ran twice...
      expect(count(by.get(id!), 'effect')).toBe(2);
      // ...but the late run could not change the record
      const after = await rowOf(id!);
      expect(after).toMatchObject({ status: 'COMPLETED', attempts: 2, lockedBy: null });
      expect(after.completedAt).toEqual(done.completedAt);
      expect(await prisma.outboxEvent.count({ where: { status: { not: 'COMPLETED' } } })).toBe(0);
      expect(Y.err()).not.toMatch(/deadlock/i);
    }, 120_000);
  });

  describe('database health during all of the above', () => {
    it('PostgreSQL logged no deadlock while these tests ran', () => {
      if (!existsSync(PG_LOG)) {
        console.warn('PostgreSQL log not readable here: deadlock check not run');
        return;
      }
      const text = readFileSync(PG_LOG).subarray(pgLogOffset).toString('utf8');
      expect(text).not.toMatch(/deadlock detected/i);
    });
  });
});
