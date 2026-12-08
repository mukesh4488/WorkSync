import './github-test-env';
import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import request from 'supertest';
import { TEST_TOKEN_KEY } from './github-test-env';
import { TokenCrypto } from '../src/github/token-crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConfig } from '../src/queue/queue.config';
import { QueueConnection } from '../src/queue/queue-connection';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => Promise<boolean> | boolean, ms = 60_000, what = 'condition') => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const API_DIR = resolve(__dirname, '..');
const DIST = join(API_DIR, 'dist');
const PRELOAD = join(API_DIR, 'test/fixtures/frozen-worker-preload.ts');
const crypto = new TokenCrypto(TEST_TOKEN_KEY);

/** The newest file under a directory (by modification time). */
function newest(dir: string, ext: string): number {
  let t = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) t = Math.max(t, newest(p, ext));
    else if (e.name.endsWith(ext) && !e.name.endsWith('.spec.ts'))
      t = Math.max(t, statSync(p).mtimeMs);
  }
  return t;
}

/** A real, separate OS process running the BUILT worker (`dist/worker.js`), able to be frozen. */
class RealWorker {
  readonly child: ChildProcess;
  private text = '';
  constructor(gateTypes: string[], gateFile: string, extraEnv: Record<string, string> = {}) {
    this.child = spawn(
      process.execPath,
      ['--require', 'tsx/cjs', '--require', PRELOAD, join(DIST, 'worker.js')],
      {
        cwd: API_DIR,
        env: {
          ...process.env,
          WORKER_DIST: DIST,
          GATE_TYPES: gateTypes.join(','),
          GATE_FILE: gateFile,
          LEASE_MS: '2000',
          LOCK_MS: '1500',
          STALLED_MS: '500',
          WORKER_HEALTH_PORT: '0',
          LOG_LEVEL: 'info',
          ...extraEnv,
        },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    this.child.stdout!.on('data', (d: Buffer) => (this.text += d.toString()));
    this.child.stderr!.on('data', (d: Buffer) => (this.text += d.toString()));
  }
  out = () => this.text;
  async waitFor(re: RegExp, ms = 60_000): Promise<RegExpMatchArray> {
    let m: RegExpMatchArray | null = null;
    try {
      await until(() => (m = this.text.match(re)) !== null, ms, String(re));
    } catch (e) {
      throw new Error(
        `${(e as Error).message}\n--- worker output (tail) ---\n${this.text.slice(-3000)}`,
      );
    }
    return m!;
  }
  signal(sig: NodeJS.Signals) {
    try {
      process.kill(-this.child.pid!, sig);
    } catch {
      /* already gone */
    }
  }
  freeze() {
    this.signal('SIGSTOP');
  }
  thaw() {
    this.signal('SIGCONT');
  }
  kill() {
    this.signal('SIGCONT');
    this.signal('SIGKILL');
  }
}

type Seed = { messageId: string; type: string };
interface Scenario {
  name: string;
  /** The handler the stale worker is held at. */
  type: string;
  seed(): Promise<Seed>;
  /** What the handler's effects look like in the database. */
  effects(): Promise<Record<string, unknown>>;
  /** What B's effects must look like when B is done. */
  afterB: Record<string, unknown>;
  /** Removes the natural idempotency guards of B's effects, so only the fence can stop the stale run. */
  strip(): Promise<void>;
  /** What the database must look like after the stripped state and the stale run. */
  afterStrip: Record<string, unknown>;
}

/**
 * Fencing of stale workers (ADR-040). Worker A is the built production worker in its own process. It
 * CLAIMS a message and stops at the gate in front of the real handler; the test freezes it (SIGSTOP),
 * so its heartbeat stops and its lease runs out. Worker B (the test's own app) takes the message over
 * through the normal recovery and completes it. Then A is thawed: it runs the real handler with the
 * token of its old claim. It must not change anything.
 *
 * Each case runs twice: "natural" (B's effects and the idempotency guards are left as they are) and
 * "guards stripped" (B's effects are removed again, so a stale run that was NOT fenced would redo
 * them): the second form proves the fence, not the guards, is what stops the stale run.
 */
describe('Stale workers cannot commit effects (e2e, real PostgreSQL and Redis, separate worker process)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;
  let config: QueueConfig;
  let conn: QueueConnection;
  let a: RealWorker | null = null;
  let gateFile = '';
  let project: { id: string; key: string };
  let n = 0;

  beforeAll(async () => {
    const stale = newest(join(API_DIR, 'src'), '.ts') - newest(DIST, '.js');
    if (!existsSync(join(DIST, 'worker.js')) || stale > 2000) {
      throw new Error('dist/ is missing or older than src/: run `npm run build` before this test');
    }
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
    config = app.get(QueueConfig);
    conn = app.get(QueueConnection);
  });
  afterAll(async () => {
    dispatcher.stop();
    await worker.stop();
    a?.kill();
    await conn.queue.obliterate({ force: true });
    await app.close();
  });
  beforeEach(async () => {
    a?.kill();
    a = null;
    dispatcher.stop();
    await worker.stop();
    gateFile = join(tmpdir(), `gate-${process.pid}-${Date.now()}`);
    rmSync(gateFile, { force: true });
    await resetProjectData(app);
    await prisma.workflow.deleteMany();
    await prisma.gitHubIntegration.deleteMany();
    await prisma.outboxEvent.deleteMany();
    await prisma.notification.deleteMany();
    await prisma.gitHubEvent.deleteMany();
    await conn.queue.obliterate({ force: true });
    config.attempts = 3;
    config.backoffMs = 20;
    config.pollMs = 20;
    config.recoverAfterMs = 0;
    config.recoverEveryMs = 50;
    config.leaseMs = 2000;
    config.lockDurationMs = 1500;
    config.stalledIntervalMs = 500;
    project = await mkProject(w.pm, w.org.id, w.workspace.id, `P${++n}`);
  });
  afterEach(() => a?.kill());

  // -------------------------------------------------------------------- the four cases

  const onlyOutbox = (type: string) =>
    prisma.outboxEvent.deleteMany({ where: { type: { not: type } } });
  const message = async (type: string) => {
    const row = await prisma.outboxEvent.findFirstOrThrow({
      where: { type },
      orderBy: { createdAt: 'asc' },
    });
    return { messageId: row.id, type };
  };

  const notification: Scenario = {
    name: 'notification (notification.task_assigned)',
    type: 'notification.task_assigned',
    async seed() {
      await mkTask(w.member, w.org.id, project.id, { assigneeIds: [w.dev.id] });
      await onlyOutbox('notification.task_assigned');
      return message('notification.task_assigned');
    },
    effects: async () => ({
      notifications: await prisma.notification.count({ where: { type: 'TASK_ASSIGNED' } }),
    }),
    afterB: { notifications: 1 },
    strip: async () => {
      await prisma.notification.deleteMany();
    },
    afterStrip: { notifications: 0 },
  };

  const mkWorkflow = () =>
    prisma.workflow.create({
      data: {
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        name: 'Fence drill',
        enabled: true,
        triggerType: 'task.created',
        trigger: { type: 'task.created' },
        conditions: [],
        actions: [{ type: 'task.add_comment', text: 'automation ran' }],
        createdById: w.admin.id,
      } as never,
    });

  const workflowEffects = async () => ({
    executions: await prisma.workflowExecution.count(),
    succeeded: await prisma.workflowExecution.count({ where: { status: 'SUCCEEDED' } }),
    runMessages: await prisma.outboxEvent.count({ where: { type: 'workflow.execution.run' } }),
    logs: await prisma.workflowExecutionLog.count(),
    comments: await prisma.taskComment.count(),
  });

  const engine: Scenario = {
    name: 'workflow engine (task.created -> execution)',
    type: 'task.created',
    async seed() {
      await mkWorkflow();
      await mkTask(w.member, w.org.id, project.id, {});
      await onlyOutbox('task.created');
      return message('task.created');
    },
    effects: workflowEffects,
    // B queues the execution, then runs it: one execution, one log line, one comment
    afterB: { executions: 1, succeeded: 1, runMessages: 1, logs: 1, comments: 1 },
    strip: async () => {
      await prisma.taskComment.deleteMany();
      await prisma.workflowExecutionLog.deleteMany();
      await prisma.workflowExecution.deleteMany();
      await prisma.outboxEvent.deleteMany({ where: { type: 'workflow.execution.run' } });
    },
    afterStrip: { executions: 0, succeeded: 0, runMessages: 0, logs: 0, comments: 0 },
  };

  const runner: Scenario = {
    name: 'workflow runner (workflow.execution.run -> actions)',
    type: 'workflow.execution.run',
    async seed() {
      await mkWorkflow();
      await mkTask(w.member, w.org.id, project.id, {});
      await onlyOutbox('task.created'); // the only message in the queue: A turns it into the run message
      return { messageId: '', type: 'workflow.execution.run' };
    },
    effects: workflowEffects,
    afterB: { executions: 1, succeeded: 1, runMessages: 1, logs: 1, comments: 1 },
    strip: async () => {
      // a finished execution cannot be changed (the database refuses), so it is replaced by an
      // identical one that has not run yet
      const old = await prisma.workflowExecution.findFirstOrThrow();
      await prisma.taskComment.deleteMany();
      await prisma.workflowExecutionLog.deleteMany();
      await prisma.workflowExecution.delete({ where: { id: old.id } });
      await prisma.workflowExecution.create({
        data: {
          id: old.id,
          organizationId: old.organizationId,
          workflowId: old.workflowId,
          workflowName: old.workflowName,
          workflowVersion: old.workflowVersion,
          definition: old.definition as never,
          eventId: old.eventId,
          eventType: old.eventType,
          context: old.context as never,
          depth: old.depth,
          ancestorWorkflowIds: old.ancestorWorkflowIds,
        },
      });
    },
    afterStrip: { executions: 1, succeeded: 0, runMessages: 1, logs: 0, comments: 0 },
  };

  // GitHub: a signed "pull request merged" delivery for a task of the project
  const github: Scenario = {
    name: 'GitHub event (github.event.received -> link, merge, activity)',
    type: 'github.event.received',
    async seed() {
      const integration = await prisma.gitHubIntegration.create({
        data: {
          organizationId: w.org.id,
          connectedById: w.owner.id,
          githubUserId: '1',
          githubLogin: 'octo',
          accessTokenEnc: crypto.encrypt('tok', `github-token:${w.org.id}`),
        },
      });
      const id = randomUUID();
      const secret = randomBytes(32).toString('hex');
      await prisma.gitHubRepository.create({
        data: {
          id,
          organizationId: w.org.id,
          integrationId: integration.id,
          workspaceId: w.workspace.id,
          githubRepoId: '777',
          fullName: 'acme/repo-777',
          webhookSecretEnc: crypto.encrypt(secret, `github-webhook:${w.org.id}:${id}`),
        },
      });
      await w.pm.b
        .patch(`${API}/organizations/${w.org.id}/projects/${project.id}`)
        .send({ githubMergeCompletes: true })
        .expect(200);
      const t = await mkTask(w.pm, w.org.id, project.id, {});
      const raw = JSON.stringify({
        action: 'closed',
        number: 9,
        pull_request: {
          number: 9,
          title: `${t.key} done`,
          html_url: 'https://github.com/acme/repo/pull/9',
          state: 'closed',
          merged: true,
          head: { ref: 'main' },
        },
        repository: { id: 777 },
      });
      const res = await request(app.getHttpServer())
        .post(`${API}/webhooks/github/${id}`)
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'pull_request')
        .set('X-GitHub-Delivery', randomUUID())
        .set(
          'X-Hub-Signature-256',
          `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
        )
        .send(raw);
      expect([200, 202]).toContain(res.status);
      await onlyOutbox('github.event.received');
      return message('github.event.received');
    },
    effects: async () => ({
      eventStatus: (await prisma.gitHubEvent.findFirstOrThrow()).status,
      links: await prisma.taskGitHubLink.count(),
      activities: await prisma.activity.count({
        where: { type: { in: ['task.pr_linked', 'task.pr_merged'] } },
      }),
      taskEvents: await prisma.outboxEvent.count({
        where: { type: { not: 'github.event.received' } },
      }),
    }),
    // linked once, merged once, the task completed once (its status-change event and the
    // pull-request-merged event for workflows)
    afterB: { eventStatus: 'PROCESSED', links: 1, activities: 2, taskEvents: 2 },
    strip: async () => {
      await prisma.gitHubEvent.updateMany({ data: { status: 'RECEIVED', processedAt: null } });
      await prisma.taskGitHubLink.deleteMany();
      await prisma.activity.deleteMany({
        where: { type: { in: ['task.pr_linked', 'task.pr_merged'] } },
      });
      await prisma.outboxEvent.deleteMany({ where: { type: { not: 'github.event.received' } } });
    },
    afterStrip: { eventStatus: 'RECEIVED', links: 0, activities: 0, taskEvents: 0 },
  };

  // -------------------------------------------------------------------- the scenario runner

  /**
   * A claims and is frozen at the gate; B takes over and completes; (optionally the guards are
   * stripped); A is thawed. Returns what was observed.
   */
  async function frozenWorkerScenario(s: Scenario, stripGuards: boolean) {
    const seeded = await s.seed();
    a = new RealWorker([s.type], gateFile);
    await a.waitFor(/WorkSync worker is running/);
    // A dispatches and claims the message, then waits at the gate in front of the real handler
    const gated = await a.waitFor(
      new RegExp(`GATED ${s.type.replaceAll('.', '\\.')} (\\S+) (\\d+)`),
    );
    const id = gated[1]!;
    if (seeded.messageId) expect(id).toBe(seeded.messageId);
    const claimed = await prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
    expect(claimed.status).toBe('PROCESSING');
    expect(claimed.attempts).toBe(1);
    const aToken = claimed.lockedBy;
    expect(aToken).not.toBeNull();
    a.freeze(); // the process stops: no heartbeat, no handler; its lease runs out
    const effectsBefore = await s.effects();

    // B: the test's own application takes the message over through the normal recovery
    dispatcher.startBackground();
    worker.start();
    await until(
      async () =>
        (await prisma.outboxEvent.findUniqueOrThrow({ where: { id } })).status === 'COMPLETED',
      60_000,
      'B to complete the message',
    );
    // everything B started (queued run messages, notifications) has settled
    await until(
      async () =>
        (await prisma.outboxEvent.count({ where: { status: { not: 'COMPLETED' } } })) === 0,
      60_000,
      'B to finish all messages',
    );
    const done = await prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
    expect(done.attempts).toBe(2); // A's claim, then B's
    expect(done.lockedBy).toBeNull();
    const effectsB = await s.effects();
    expect(effectsB).toEqual(s.afterB);

    if (stripGuards) await s.strip();
    const effectsBeforeThaw = await s.effects();
    const rowsBeforeThaw = await prisma.outboxEvent.findMany({ orderBy: { id: 'asc' } });

    // A wakes up with the token of its old claim and runs the real handler
    writeFileSync(gateFile, 'go');
    a.thaw();
    await a.waitFor(new RegExp(`(RAN|ERR) ${id}`));
    await a.waitFor(/no longer owned by this run/, 30_000); // the worker's own log line
    await sleep(1500); // time for anything A might still do (heartbeat, queue bookkeeping)

    return { id, aToken, done, effectsBefore, effectsB, effectsBeforeThaw, rowsBeforeThaw };
  }

  const cases = [notification, github, engine, runner];
  describe.each([false, true])('guards stripped = %s', (strip) => {
    it.each(cases.map((c) => [c.name, c] as const))(
      '%s: the stale worker changes nothing',
      async (_name, s) => {
        const r = await frozenWorkerScenario(s, strip);
        // A's handler hit the fence and was rolled back; it did not run to the end
        expect(a!.out()).toMatch(new RegExp(`ERR ${r.id} LeaseLostError`));
        expect(a!.out()).not.toMatch(new RegExp(`RAN ${r.id}`));

        // the database is exactly what it was before A woke up: no second effect ...
        expect(await s.effects()).toEqual(strip ? s.afterStrip : s.afterB);
        expect(await s.effects()).toEqual(r.effectsBeforeThaw);
        // ... and B's record of the message was not overwritten
        const after = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: r.id } });
        expect(after.status).toBe('COMPLETED');
        expect(after.attempts).toBe(2);
        expect(after.completedAt!.getTime()).toBe(r.done.completedAt!.getTime());
        expect(after.lockedBy).toBeNull();
        const rows = await prisma.outboxEvent.findMany({ orderBy: { id: 'asc' } });
        expect(rows.map((x) => [x.id, x.status, x.attempts, x.completedAt?.getTime()])).toEqual(
          r.rowsBeforeThaw.map((x) => [x.id, x.status, x.attempts, x.completedAt?.getTime()]),
        );
        expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
      },
      120_000,
    );
  });

  // -------------------------------------------------------------------- a lease that ran out, nobody took over

  it('a lease that ran out during the handler is not honoured even if nobody took over; the message is then claimed again and done once', async () => {
    const s = notification;
    await s.seed();
    a = new RealWorker([s.type], gateFile);
    await a.waitFor(/WorkSync worker is running/);
    const gated = await a.waitFor(/GATED notification\.task_assigned (\S+) 1/);
    const id = gated[1]!;
    a.freeze();
    // wait until the lease has really run out; nobody else is running
    await until(
      async () =>
        (
          await prisma.$queryRaw<{ expired: boolean }[]>`
            SELECT "leaseUntil" < clock_timestamp() AS "expired" FROM "outbox_events" WHERE "id" = ${id}::uuid`
        )[0]!.expired,
      30_000,
      'the lease to run out',
    );
    const stuck = await prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
    expect(stuck.status).toBe('PROCESSING'); // still A's record, but expired
    expect(await prisma.notification.count()).toBe(0);
    writeFileSync(gateFile, 'go');
    a.thaw();
    // the first run (attempt 1) hits the fence: its lease had run out, although nobody took over ...
    await a.waitFor(new RegExp(`ERR ${id} LeaseLostError`));
    // ... the message is then claimed again (by A's own queue, after its stalled check, or by
    // recovery) as attempt 2, and that run commits its effect once
    await until(
      async () =>
        (await prisma.outboxEvent.findUniqueOrThrow({ where: { id } })).status === 'COMPLETED',
      60_000,
      'the message to be done after the lost lease',
    );
    await sleep(1000);
    const done = await prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
    expect(done.attempts).toBe(2);
    expect(await prisma.notification.count()).toBe(1);
    expect(a.out().match(new RegExp(`ERR ${id}`, 'g'))?.length).toBe(1);
    expect(a.out().match(new RegExp(`RAN ${id}`, 'g'))?.length).toBe(1);
  }, 120_000);

  it('a heartbeat cannot bring an expired lease back to life, and a renewal is tied to its own attempt', async () => {
    const s = notification;
    await s.seed();
    const [row] = await prisma.outboxEvent.findMany();
    const x = new OutboxWorker(
      prisma,
      app.get(OutboxWorker)['registry'],
      conn,
      Object.assign(Object.create(config), { leaseMs: 700 }) as QueueConfig,
    ) as unknown as {
      claim(id: string): Promise<{ attempts: number } | null>;
      renew(id: string, attempt: number): Promise<void>;
    };
    await x.claim(row!.id);
    const lease = () => prisma.outboxEvent.findUniqueOrThrow({ where: { id: row!.id } });
    const first = (await lease()).leaseUntil!.getTime();
    await sleep(150);
    await x.renew(row!.id, 2); // the wrong attempt: nothing changes
    expect((await lease()).leaseUntil!.getTime()).toBe(first);
    await x.renew(row!.id, 1); // the live lease of attempt 1 is extended
    expect((await lease()).leaseUntil!.getTime()).toBeGreaterThan(first);
    await sleep(900); // now it has run out
    const expired = (await lease()).leaseUntil!.getTime();
    await x.renew(row!.id, 1);
    expect((await lease()).leaseUntil!.getTime()).toBe(expired); // not revived
  }, 30_000);

  // -------------------------------------------------------------------- the fence and the commit are one step

  it('the fence holds the message row until the effect commits: a takeover cannot slip in between', async () => {
    const s = notification;
    await s.seed();
    const [row] = await prisma.outboxEvent.findMany();
    // claim as "worker X" with a lease of 700 ms, through the production code
    const x = new OutboxWorker(
      prisma,
      app.get(OutboxWorker)['registry'],
      conn,
      Object.assign(Object.create(config), { leaseMs: 700 }) as QueueConfig,
    ) as unknown as {
      claim(id: string): Promise<{ attempts: number } | null>;
      fenceFor(id: string, attempt: number): { assertOwned(tx: unknown): Promise<void> };
    };
    const claimed = await x.claim(row!.id);
    expect(claimed?.attempts).toBe(1);
    const fence = x.fenceFor(row!.id, 1);

    const effect = prisma.$transaction(async (tx) => {
      await tx.notification.create({
        data: {
          organizationId: w.org.id,
          recipientId: w.dev.id,
          type: 'TASK_ASSIGNED',
          ref: { taskId: randomUUID(), projectId: project.id },
          dedupeKey: `fence-test:${randomUUID()}`,
        },
      });
      await fence.assertOwned(tx); // passes: the lease is live; the row is now locked
      await sleep(1200); // the lease runs out while the transaction is still open
    });
    await sleep(900); // the lease has run out; now a second worker tries to take the message over
    const waitedFrom = Date.now();
    const y = (
      await prisma.$queryRaw<{ id: string }[]>`
      UPDATE "outbox_events" SET "status" = 'PROCESSING', "attempts" = "attempts" + 1,
             "lockedBy" = 'worker-y', "leaseUntil" = now() + interval '60 seconds'
      WHERE "id" = ${row!.id}::uuid AND "status" = 'PROCESSING' AND "leaseUntil" < clock_timestamp()
      RETURNING "id"`
    ).length;
    // the takeover returned only after the first transaction ended: it had to wait for the row lock,
    // and the effect is already committed and visible to another connection at that moment
    const waited = Date.now() - waitedFrom;
    const visible = await prisma.notification.count({
      where: { dedupeKey: { startsWith: 'fence-test:' } },
    });
    await effect;
    expect(y).toBe(1);
    expect(waited).toBeGreaterThanOrEqual(150);
    expect(visible).toBe(1);
    // and from now on the first worker's token is worthless
    await expect(prisma.$transaction((tx) => fence.assertOwned(tx))).rejects.toThrow(
      /no longer owned/,
    );
  }, 60_000);

  // -------------------------------------------------------------------- the failure path of the GitHub handler

  /**
   * The retry-limit failure path of the GitHub event handler (`markFailed`) is fenced like the effects:
   * the event is marked FAILED only by the run that still owns the message, in one transaction with the
   * ownership check. Worker A is the built production worker with an injected processing error (only the
   * error is injected; `handle`, the retry-limit rule, `markFailed`, the transaction and the fence are the
   * product's) and an attempt limit of 3; its message is claimed as attempt 3, so it reaches the failure
   * path. A is frozen right in front of the real `markFailed`.
   */
  const LIMIT = 3;
  async function githubAtRetryLimit(extra: Record<string, string>) {
    const seeded = await github.seed();
    // two attempts were already used, so A's claim is the third: the retry limit
    await prisma.outboxEvent.update({
      where: { id: seeded.messageId },
      data: { attempts: LIMIT - 1 },
    });
    const eventId = (await prisma.gitHubEvent.findFirstOrThrow()).id;
    const mfGate = `${gateFile}-markfailed`;
    rmSync(mfGate, { force: true });
    a = new RealWorker([], gateFile, {
      FAIL_GITHUB: '1',
      ATTEMPTS: String(LIMIT),
      MARKFAILED_GATE_FILE: mfGate,
      ...extra,
    });
    await a.waitFor(/WorkSync worker is running/);
    return { id: seeded.messageId, eventId, mfGate };
  }
  const eventNow = (eventId: string) =>
    prisma.gitHubEvent.findUniqueOrThrow({ where: { id: eventId } });
  const rowNow = (id: string) => prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
  const takeOverAs = async (id: string, who: string, lease: string) => {
    await until(
      async () =>
        (
          await prisma.$queryRaw<{ expired: boolean }[]>`
            SELECT "leaseUntil" < clock_timestamp() AS "expired" FROM "outbox_events" WHERE "id" = ${id}::uuid`
        )[0]!.expired,
      30_000,
      "A's lease to run out",
    );
    const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE "outbox_events" SET "status" = 'PROCESSING', "attempts" = "attempts" + 1,
              "lockedBy" = '${who}', "leaseUntil" = now() + interval '${lease}'
       WHERE "id" = $1::uuid AND "status" = 'PROCESSING' AND "leaseUntil" < clock_timestamp()
       RETURNING "id"`,
      id,
    );
    expect(rows.length).toBe(1);
  };

  it('failure path: a stale worker cannot mark the event FAILED while another worker owns the message and is still working on it', async () => {
    const { id, eventId, mfGate } = await githubAtRetryLimit({});
    const gated = await a!.waitFor(new RegExp(`GATED_MARKFAILED ${id} (\\d+)`));
    expect(Number(gated[1])).toBe(LIMIT); // A is at the retry limit and in front of markFailed
    expect((await rowNow(id)).status).toBe('PROCESSING');
    a!.freeze();

    // B takes the message over (its lease is live) and has not finished: the event is still RECEIVED
    await takeOverAs(id, 'worker-b', '60 seconds');
    const before = await rowNow(id);
    expect(before.lockedBy).toBe('worker-b');
    expect(before.attempts).toBe(LIMIT + 1);
    expect((await eventNow(eventId)).status).toBe('RECEIVED');

    writeFileSync(mfGate, 'go');
    a!.thaw();
    await a!.waitFor(new RegExp(`MARKFAILED_ERR ${id} LeaseLostError`));
    await sleep(1500);

    // A wrote nothing: the event is untouched and B's claim is exactly as it was
    const event = await eventNow(eventId);
    expect(event.status).toBe('RECEIVED');
    expect(event.error).toBeNull();
    expect(event.processedAt).toBeNull();
    const after = await rowNow(id);
    expect([after.status, after.lockedBy, after.attempts, after.leaseUntil?.getTime()]).toEqual([
      'PROCESSING',
      'worker-b',
      LIMIT + 1,
      before.leaseUntil!.getTime(),
    ]);
    expect(after.lastError).toBeNull();
    expect(a!.out()).not.toMatch(new RegExp(`MARKFAILED_DONE ${id}`));

    // B's work was not prevented: once B's lease ends, a normal worker still processes the event
    a!.kill();
    await prisma.$executeRaw`UPDATE "outbox_events" SET "leaseUntil" = now() - interval '1 second' WHERE "id" = ${id}::uuid`;
    dispatcher.startBackground();
    worker.start();
    await until(
      async () => (await rowNow(id)).status === 'COMPLETED',
      60_000,
      'the message to complete',
    );
    expect((await eventNow(eventId)).status).toBe('PROCESSED');
    expect(await prisma.taskGitHubLink.count()).toBe(1);
  }, 120_000);

  it.each([false, true])(
    'failure path: a stale worker cannot mark the event FAILED after another worker completed the message (guards stripped = %s)',
    async (strip) => {
      const { id, eventId, mfGate } = await githubAtRetryLimit({});
      await a!.waitFor(new RegExp(`GATED_MARKFAILED ${id} ${LIMIT}`));
      a!.freeze();

      // B (the test's own application) takes over by recovery and completes the message for real
      dispatcher.startBackground();
      worker.start();
      await until(async () => (await rowNow(id)).status === 'COMPLETED', 60_000, 'B to complete');
      await until(
        async () =>
          (await prisma.outboxEvent.count({ where: { status: { not: 'COMPLETED' } } })) === 0,
        60_000,
        'B to finish all messages',
      );
      expect((await eventNow(eventId)).status).toBe('PROCESSED');
      if (strip) await github.strip(); // the event is RECEIVED again: only the fence can stop A
      const eventBefore = await eventNow(eventId);
      expect(eventBefore.status).toBe(strip ? 'RECEIVED' : 'PROCESSED');
      const rowBefore = await rowNow(id);
      expect(rowBefore.status).toBe('COMPLETED');
      expect(rowBefore.attempts).toBe(LIMIT + 1);

      writeFileSync(mfGate, 'go');
      a!.thaw();
      await a!.waitFor(new RegExp(`MARKFAILED_ERR ${id} LeaseLostError`));
      await sleep(1500);

      const event = await eventNow(eventId);
      expect(event.status).toBe(strip ? 'RECEIVED' : 'PROCESSED');
      expect(event.error).toBeNull();
      expect(event.processedAt?.getTime() ?? null).toBe(eventBefore.processedAt?.getTime() ?? null);
      const after = await rowNow(id);
      expect([after.status, after.attempts, after.completedAt?.getTime(), after.lockedBy]).toEqual([
        'COMPLETED',
        LIMIT + 1,
        rowBefore.completedAt!.getTime(),
        null,
      ]);
      expect(await prisma.gitHubEvent.count({ where: { status: 'FAILED' } })).toBe(0);
      expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
    },
    120_000,
  );

  it('failure path: the current owner that reaches the retry limit still marks the event FAILED', async () => {
    const { id, eventId, mfGate } = await githubAtRetryLimit({});
    writeFileSync(mfGate, 'go'); // nobody freezes this worker: it owns the message throughout
    await a!.waitFor(new RegExp(`MARKFAILED_DONE ${id}`));
    const event = await eventNow(eventId);
    expect(event.status).toBe('FAILED');
    expect(event.error).toBe('injected processing failure');
    expect(event.processedAt).not.toBeNull();
    expect(a!.out()).not.toMatch(new RegExp(`MARKFAILED_ERR ${id}`));
    // The message's own failure record is written by the worker AFTER the handler has thrown (release),
    // i.e. after markFailed returned: wait for it (bounded, condition-based), do not read it at once.
    const recorded = async () => (await rowNow(id)).lastError === 'injected processing failure';
    try {
      await until(recorded, 30_000, "the outbox row's failure record");
    } catch (e) {
      const row = await rowNow(id);
      throw new Error(
        `${(e as Error).message}; row: status=${row.status} attempts=${row.attempts} lastError=${row.lastError}`,
      );
    }
    const row = await rowNow(id);
    expect(row.lastError).toBe('injected processing failure');
    // and nothing else changed: the event is still FAILED with the same record, nothing was linked
    const eventAfter = await eventNow(eventId);
    expect([eventAfter.status, eventAfter.error]).toEqual([
      'FAILED',
      'injected processing failure',
    ]);
    expect(await prisma.taskGitHubLink.count()).toBe(0);
  }, 120_000);
});
