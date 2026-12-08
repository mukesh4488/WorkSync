import { TEST_TOKEN_KEY } from './github-test-env';
import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import request from 'supertest';
import { TokenCrypto } from '../src/github/token-crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxHandlerRegistry, type OutboxMessage } from '../src/queue/outbox-handlers';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConnection } from '../src/queue/queue-connection';
import { QueueConfig } from '../src/queue/queue.config';
import { OrgChangeRelay } from '../src/realtime/org-change-relay';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, mkTask, World } from './project-helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => Promise<boolean> | boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error('timed out waiting');
};

/**
 * Durable recovery of outbox messages (ADR-040), against a real PostgreSQL and a real Redis.
 *
 * "Redis loses data" is simulated by deleting every key of this test's private queue prefix: to the
 * application that is exactly an empty Redis (new volume, new host, restore from a backup).
 * "A worker dies" is real: a separate worker process (fixtures/outbox-worker-process.ts) is killed
 * with SIGKILL while its handler is running.
 */
describe('Outbox durable state and recovery (e2e, real PostgreSQL and Redis)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;
  let config: QueueConfig;
  let conn: QueueConnection;
  let ran: Map<string, number>;
  let behaviour: (m: OutboxMessage, run: number) => Promise<void>;
  let children: ChildProcess[] = [];
  /** Handlers held at a gate are let go after every test, so a failing test cannot hang the suite. */
  let openGates: (() => void)[] = [];
  let n = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
    config = app.get(QueueConfig);
    conn = app.get(QueueConnection);
    app.get(OutboxHandlerRegistry).register('test.event', async (m) => {
      const run = (ran.get(m.id) ?? 0) + 1;
      ran.set(m.id, run);
      await behaviour(m, run);
    });
  });
  afterAll(async () => {
    dispatcher.stop();
    await worker.stop();
    await conn.queue.obliterate({ force: true });
    await app.close();
  });
  const killChildren = () => {
    for (const c of children) {
      try {
        if (c.pid) process.kill(-c.pid, 'SIGKILL');
      } catch {
        /* already dead */
      }
    }
    children = [];
  };
  beforeEach(async () => {
    jest.restoreAllMocks();
    killChildren();
    dispatcher.stop();
    await worker.stop();
    await prisma.outboxEvent.deleteMany();
    await conn.queue.obliterate({ force: true });
    ran = new Map();
    behaviour = async () => undefined;
    config.attempts = 3;
    config.backoffMs = 20;
    config.recoverAfterMs = 0; // "handed over a moment ago" counts as stale in these tests
    config.recoverWindowMs = 24 * 3600_000;
    config.recoverEveryMs = 50;
    config.pollMs = 20;
    config.leaseMs = 600;
    config.lockDurationMs = 300;
    config.stalledIntervalMs = 200;
  });
  afterEach(() => {
    for (const open of openGates) open();
    openGates = [];
    killChildren();
  });

  const add = (type = 'test.event', payload: object = { n: ++n }) =>
    prisma.outboxEvent.create({
      data: {
        organizationId: w.org.id,
        type,
        payload,
        dedupeKey: `recovery:${n}:${Date.now()}:${Math.random()}`,
      },
    });
  const row = (id: string) => prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
  const loseRedis = () => conn.queue.obliterate({ force: true });
  const recover = async () => {
    await sleep(5); // the hand-over time must be before "now"
    return dispatcher.recoverStale();
  };
  const jobsInRedis = async () => {
    const c = await conn.queue.getJobCounts('waiting', 'delayed', 'active', 'completed', 'failed');
    return Object.values(c).reduce((a, b) => a + b, 0);
  };

  /** Starts the real worker process. Resolves when its handler has started for the first time. */
  function startChild(mode: 'hang' | 'fail-then-hang') {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'test/fixtures/outbox-worker-process.ts', mode],
      {
        cwd: resolve(__dirname, '..'),
        env: { ...process.env, LOG_LEVEL: 'silent' },
        detached: true, // its own process group, so the whole group can be killed
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push(child);
    let out = '';
    let err = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr!.on('data', (d: Buffer) => (err += d.toString()));
    return {
      pid: child.pid!,
      output: () => out,
      stderr: () => err,
      ready: () => until(() => out.includes('READY') || err.includes('Error'), 30_000),
      started: (attempt: number) =>
        until(() => new RegExp(`STARTED \\S+ ${attempt}\\b`).test(out), 30_000),
      kill: () => process.kill(-child.pid!, 'SIGKILL'),
    };
  }

  describe('the states, written to the database as the work moves', () => {
    it('PENDING → DISPATCHED → PROCESSING (lease, renewed while running) → COMPLETED', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      openGates.push(() => release());
      behaviour = async () => gate;
      const e = await add();
      expect(e.status).toBe('PENDING');
      await dispatcher.dispatchBatch();
      expect(await row(e.id)).toMatchObject({ status: 'DISPATCHED', attempts: 0 });
      worker.start();
      await until(async () => (await row(e.id)).status === 'PROCESSING');
      const first = await row(e.id);
      expect(first).toMatchObject({ attempts: 1, lastError: null });
      expect(first.lockedBy).toEqual(expect.any(String));
      await sleep(config.leaseMs * 1.6); // longer than one lease: only a renewal keeps it alive
      const later = await row(e.id);
      expect(later.status).toBe('PROCESSING');
      expect(later.leaseUntil!.getTime()).toBeGreaterThan(Date.now());
      expect(later.leaseUntil!.getTime()).toBeGreaterThan(first.leaseUntil!.getTime());
      expect(await recover()).toBe(0); // a live lease is never recovered
      release();
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      expect(await row(e.id)).toMatchObject({
        attempts: 1,
        lastError: null,
        lockedBy: null,
        leaseUntil: null,
        completedAt: expect.any(Date),
      });
    });

    it('a failed attempt goes back to DISPATCHED with its reason, and FAILED after the last one', async () => {
      behaviour = async () => {
        throw new Error('always broken');
      };
      config.attempts = 2;
      config.backoffMs = 400;
      const e = await add();
      await dispatcher.dispatchBatch();
      worker.start();
      await until(async () => (await row(e.id)).lastError === 'always broken');
      expect(await row(e.id)).toMatchObject({ status: 'DISPATCHED', attempts: 1, lockedBy: null });
      await until(async () => (await row(e.id)).status === 'FAILED');
      expect(await row(e.id)).toMatchObject({ attempts: 2, lastError: 'always broken' });
      await loseRedis();
      expect(await recover()).toBe(0); // a failure that was recorded is left for a person
      await sleep(150);
      expect(ran.get(e.id)).toBe(2);
    });
  });

  describe('1. a first attempt that dies halfway (the case the earlier version could not recover)', () => {
    it('worker process killed while the handler runs, Redis intact: the message is recovered and finishes', async () => {
      const e = await add();
      await dispatcher.dispatchBatch();
      const child = startChild('hang');
      await child.ready();
      await child.started(1);
      // The database says exactly what happened: started once, no error, lease held by the child.
      expect(await row(e.id)).toMatchObject({ status: 'PROCESSING', attempts: 1, lastError: null });
      child.kill();
      worker.start();
      dispatcher.startBackground();
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      expect(ran.get(e.id)).toBe(1); // run by the surviving worker; the dead one never finished
      expect(await row(e.id)).toMatchObject({ attempts: 2, lastError: null, lockedBy: null });
      await sleep(300);
      expect(ran.get(e.id)).toBe(1);
    });

    it('the same, and Redis is lost at the same moment', async () => {
      const e = await add();
      await dispatcher.dispatchBatch();
      const child = startChild('hang');
      await child.ready();
      await child.started(1);
      child.kill();
      await loseRedis();
      worker.start();
      dispatcher.startBackground();
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      expect(ran.get(e.id)).toBe(1);
      expect((await row(e.id)).attempts).toBe(2);
    });
  });

  describe('2. a retry that is interrupted while it runs', () => {
    it('attempt 1 failed, attempt 2 was killed mid-run: recovered, runs again, finishes once', async () => {
      const e = await add();
      await dispatcher.dispatchBatch();
      const child = startChild('fail-then-hang');
      await child.ready();
      await child.started(2); // attempt 1 threw (recorded), attempt 2 is running
      const mid = await row(e.id);
      expect(mid).toMatchObject({ status: 'PROCESSING', attempts: 2 });
      expect(mid.lastError).toBe('first attempt fails'); // the retry in progress, with its history
      child.kill();
      worker.start();
      dispatcher.startBackground();
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      expect(ran.get(e.id)).toBe(1);
      expect(await row(e.id)).toMatchObject({ attempts: 3, lastError: null });
    });
  });

  describe('3. Redis loses the job before it ran', () => {
    it('a handed-over message that Redis lost is queued again and runs once', async () => {
      const e = await add();
      expect(await dispatcher.dispatchBatch()).toBe(1);
      expect(await jobsInRedis()).toBe(1);
      await loseRedis();
      expect(await jobsInRedis()).toBe(0); // the loss itself, checked before any worker is started
      worker.start();
      await sleep(300);
      // (if this ever fails, the message below says what Redis held)
      if (ran.get(e.id) !== undefined) {
        throw new Error(
          `the lost job ran anyway: ran=${ran.get(e.id)}, row=${JSON.stringify(await row(e.id))}, ` +
            `redis=${JSON.stringify(await conn.queue.getJobCounts('waiting', 'delayed', 'active', 'completed', 'failed'))}`,
        );
      }
      expect(await recover()).toBe(1);
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      await sleep(150);
      expect(ran.get(e.id)).toBe(1);
      expect(await recover()).toBe(0);
    });

    it('a message that is waiting to retry when Redis loses it is queued again and retried', async () => {
      config.backoffMs = 60_000; // the retry would wait a minute inside Redis
      behaviour = async (_m, run) => {
        if (run === 1) throw new Error('temporary failure');
      };
      const e = await add();
      await dispatcher.dispatchBatch();
      worker.start();
      await until(async () => !!(await row(e.id)).lastError);
      await loseRedis();
      await sleep(300);
      expect(ran.get(e.id)).toBe(1); // the retry is gone with Redis
      expect(await recover()).toBe(1);
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      expect(ran.get(e.id)).toBe(2); // the failed run and the recovered one, nothing more
    });
  });

  describe('4. Redis loses its data after the message was processed', () => {
    it('a COMPLETED message is never run again, whether Redis still holds it or not', async () => {
      const e = await add();
      await dispatcher.dispatchBatch();
      worker.start();
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      expect(await recover()).toBe(0); // the finished job is still in Redis
      await loseRedis();
      expect(await recover()).toBe(0); // and with Redis empty
      worker.start();
      dispatcher.startBackground();
      await sleep(400);
      expect(ran.get(e.id)).toBe(1);
      expect(await jobsInRedis()).toBe(0); // nothing was queued
    });

    it('a late duplicate delivery of a COMPLETED message does no work', async () => {
      const e = await add();
      await dispatcher.dispatchBatch();
      worker.start();
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      await conn.queue.obliterate({ force: true });
      await conn.queue.add('test.event', { outboxId: e.id }, { jobId: e.id }); // e.g. a stray job
      await sleep(400);
      expect(ran.get(e.id)).toBe(1);
      expect((await row(e.id)).attempts).toBe(1);
    });
  });

  describe('5. a job that is still in Redis is not duplicated', () => {
    it('waiting in a backlog (no worker yet)', async () => {
      const e = await add();
      await dispatcher.dispatchBatch();
      expect(await recover()).toBe(0); // the queue still holds it alive
      expect(await jobsInRedis()).toBe(1);
      worker.start();
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      await sleep(200);
      expect(ran.get(e.id)).toBe(1);
    });

    it('waiting to retry inside Redis', async () => {
      config.backoffMs = 400;
      behaviour = async (_m, run) => {
        if (run === 1) throw new Error('temporary failure');
      };
      const e = await add();
      await dispatcher.dispatchBatch();
      worker.start();
      await until(async () => !!(await row(e.id)).lastError);
      expect(await recover()).toBe(0);
      expect(await jobsInRedis()).toBe(1);
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      expect(ran.get(e.id)).toBe(2);
    });

    it('a finished record that Redis keeps for work the database says is unfinished is replaced', async () => {
      const e = await add();
      await dispatcher.dispatchBatch();
      worker.start();
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      // The database is rolled back to an earlier state (a restore of an older backup): the
      // message is DISPATCHED again while Redis holds its finished job. BullMQ alone would ignore
      // a repeated job id and the message would never run; recovery removes the record first.
      await prisma.outboxEvent.update({
        where: { id: e.id },
        data: { status: 'DISPATCHED', attempts: 0, completedAt: null, dispatchedAt: new Date() },
      });
      expect(await recover()).toBe(1);
      await until(async () => ran.get(e.id) === 2);
      await until(async () => (await row(e.id)).status === 'COMPLETED');
    });
  });

  describe('6. a handler that is executing while Redis disappears', () => {
    it('is not queued again while it keeps its lease, and finishes once', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      openGates.push(() => release());
      behaviour = async () => gate;
      const e = await add();
      await dispatcher.dispatchBatch();
      worker.start();
      await until(() => ran.get(e.id) === 1);
      await loseRedis();
      dispatcher.startBackground(); // recovery rounds run for the whole time the handler is busy
      await sleep(config.leaseMs * 2);
      expect(ran.get(e.id)).toBe(1); // no second run
      expect((await row(e.id)).status).toBe('PROCESSING');
      release();
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      await sleep(300);
      expect(ran.get(e.id)).toBe(1);
      expect(await jobsInRedis()).toBe(0);
    });

    it('fails while Redis is gone: the failure is recorded and the retry is recovered', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      openGates.push(() => release());
      behaviour = async (_m, run) => {
        if (run === 1) {
          await gate;
          throw new Error('failed while the queue was gone');
        }
      };
      const e = await add();
      await dispatcher.dispatchBatch();
      worker.start();
      await until(() => ran.get(e.id) === 1);
      await loseRedis();
      release();
      await until(async () => (await row(e.id)).lastError === 'failed while the queue was gone');
      expect(await row(e.id)).toMatchObject({ status: 'DISPATCHED', lockedBy: null });
      expect(await recover()).toBe(1); // BullMQ had no job left to retry; the database has the state
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      expect(ran.get(e.id)).toBe(2);
    });

    it('a handler that outlives its lease can run twice; the late one cannot overwrite the result', async () => {
      // Not reachable while the heartbeat works (a frozen process, a lost network to the database):
      // simulated by taking the lease away. This is the documented at-least-once case.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      openGates.push(() => release());
      behaviour = async (_m, run) => {
        if (run === 1) await gate;
      };
      const e = await add();
      await dispatcher.dispatchBatch();
      worker.start();
      await until(() => ran.get(e.id) === 1);
      await prisma.outboxEvent.update({
        where: { id: e.id },
        data: {
          lockedBy: 'a-worker-that-was-given-up-on',
          leaseUntil: new Date(Date.now() - 1000),
        },
      });
      await loseRedis();
      expect(await recover()).toBe(1);
      await until(async () => (await row(e.id)).status === 'COMPLETED');
      const done = await row(e.id);
      expect(ran.get(e.id)).toBe(2); // two runs: delivery is at least once
      release(); // the first run now ends; its completion must not change the record
      await sleep(300);
      expect(await row(e.id)).toMatchObject({ status: 'COMPLETED', completedAt: done.completedAt });
    });
  });

  describe('7. recovery after Redis and the worker restart', () => {
    it('Redis lost and the worker stopped: a new worker and dispatcher finish the work by themselves', async () => {
      const handed = [await add(), await add(), await add()];
      await dispatcher.dispatchBatch();
      await loseRedis();
      await worker.stop(); // nothing is listening; the database holds three unfinished messages
      expect(await jobsInRedis()).toBe(0);
      worker.start(); // a restarted worker process
      dispatcher.startBackground(); // and its dispatcher: recovery runs at start-up and on a timer
      for (const e of handed) await until(async () => (await row(e.id)).status === 'COMPLETED');
      for (const e of handed) expect(ran.get(e.id)).toBe(1);
      expect(await recover()).toBe(0);
    });

    it('Redis unreachable during recovery: nothing is changed, and the next round recovers', async () => {
      const e = await add();
      await dispatcher.dispatchBatch();
      await loseRedis();
      const before = await row(e.id);
      const failing = jest
        .spyOn(conn.queue, 'addBulk')
        .mockRejectedValue(new Error('Redis is unreachable'));
      await sleep(5);
      await expect(dispatcher.recoverStale()).rejects.toThrow('unreachable');
      expect(await row(e.id)).toMatchObject({
        status: 'DISPATCHED',
        dispatchedAt: before.dispatchedAt,
      });
      failing.mockRestore();
      worker.start();
      expect(await dispatcher.recoverStale()).toBe(1);
      await until(async () => (await row(e.id)).status === 'COMPLETED');
    });
  });

  describe('bounds', () => {
    it('PENDING is the dispatcher’s business, not recovery’s', async () => {
      await add();
      expect(await recover()).toBe(0);
    });

    it('a message handed over longer ago than the window is not replayed by itself', async () => {
      const e = await add();
      await dispatcher.dispatchBatch();
      await prisma.outboxEvent.update({
        where: { id: e.id },
        data: { dispatchedAt: new Date(Date.now() - 30 * 24 * 3600_000) },
      });
      await loseRedis();
      expect(await recover()).toBe(0);
      expect((await row(e.id)).status).toBe('DISPATCHED'); // still there, visible, for a person
    });

    it('a message that was started too many times is marked FAILED instead of looping', async () => {
      config.maxTotalAttempts = 2;
      const e = await add();
      await dispatcher.dispatchBatch();
      await prisma.outboxEvent.update({
        where: { id: e.id },
        data: {
          status: 'PROCESSING',
          attempts: 2,
          lockedBy: 'dead',
          leaseUntil: new Date(Date.now() - 1000),
        },
      });
      await loseRedis();
      expect(await recover()).toBe(0);
      expect(await row(e.id)).toMatchObject({ status: 'FAILED', lockedBy: null });
      expect((await row(e.id)).lastError).toContain('gave up');
      config.maxTotalAttempts = 15;
    });
  });

  /**
   * The effects people see, through the real handlers. The crash window is forced: the effect is
   * made, then the row is put back to what a worker leaves behind when it dies before writing
   * COMPLETED (PROCESSING, lease gone), Redis is emptied and recovery runs. The handler then runs a
   * second time, as it will in that rare case, and the effect must not double.
   */
  describe('8. no duplicate notifications, GitHub event processing or workflow executions', () => {
    const crashedBeforeCompleted = (id: string) =>
      prisma.outboxEvent.update({
        where: { id },
        data: {
          status: 'PROCESSING',
          lockedBy: 'crashed-worker',
          leaseUntil: new Date(Date.now() - 1000),
          completedAt: null,
        },
      });
    const replay = async (ids: string[]) => {
      for (const id of ids) await crashedBeforeCompleted(id);
      await loseRedis();
      expect(await recover()).toBe(ids.length);
      for (const id of ids) await until(async () => (await row(id)).status === 'COMPLETED');
      for (const id of ids) expect((await row(id)).attempts).toBeGreaterThanOrEqual(2);
    };

    it('notifications', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Recovery');
      const task = await mkTask(w.member, w.org.id, project.id, {});
      await prisma.outboxEvent.deleteMany();
      await prisma.notification.deleteMany();
      const announced: string[] = [];
      jest.spyOn(app.get(OrgChangeRelay), 'publishNotification').mockImplementation(async (to) => {
        announced.push(to);
      });
      worker.start();
      await w.pm.b
        .put(`${API}/organizations/${w.org.id}/tasks/${task.id}/assignees`)
        .send({ userIds: [w.dev.id] })
        .expect(200);
      const note = await prisma.outboxEvent.findFirstOrThrow({
        where: { type: 'notification.task_assigned' },
      });
      await dispatcher.dispatchBatch();
      await until(async () => (await row(note.id)).status === 'COMPLETED');
      expect(await prisma.notification.count({ where: { type: 'TASK_ASSIGNED' } })).toBe(1);

      // 1. a finished message is not run again
      await loseRedis();
      expect(await recover()).toBe(0);
      // 2. a message whose worker died after the effect is run again, and the effect stays single
      await replay([note.id]);
      expect(await prisma.notification.count({ where: { type: 'TASK_ASSIGNED' } })).toBe(1);
      expect(announced).toHaveLength(1);
    });

    it('GitHub events', async () => {
      const crypto = new TokenCrypto(TEST_TOKEN_KEY);
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Hub');
      await prisma.gitHubIntegration.deleteMany();
      const integration = await prisma.gitHubIntegration.create({
        data: {
          organizationId: w.org.id,
          connectedById: w.owner.id,
          githubUserId: '1',
          githubLogin: 'octo',
          accessTokenEnc: crypto.encrypt('tok', `github-token:${w.org.id}`),
        },
      });
      const repoId = randomUUID();
      const secret = randomBytes(32).toString('hex');
      await prisma.gitHubRepository.create({
        data: {
          id: repoId,
          organizationId: w.org.id,
          integrationId: integration.id,
          workspaceId: w.workspace.id,
          githubRepoId: '777',
          fullName: 'acme/repo-777',
          webhookSecretEnc: crypto.encrypt(secret, `github-webhook:${w.org.id}:${repoId}`),
        },
      });
      await w.pm.b
        .patch(`${API}/organizations/${w.org.id}/projects/${project.id}`)
        .send({ githubMergeCompletes: true })
        .expect(200);
      const task = await mkTask(w.pm, w.org.id, project.id, {});
      await prisma.outboxEvent.deleteMany();
      const raw = JSON.stringify({
        action: 'closed',
        number: 9,
        pull_request: {
          number: 9,
          title: `${task.key}: done`,
          html_url: 'https://github.com/acme/repo-777/pull/9',
          state: 'closed',
          merged: true,
          head: { ref: 'feature' },
        },
        repository: { id: 777 },
      });
      worker.start();
      await request(app.getHttpServer())
        .post(`${API}/webhooks/github/${repoId}`)
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'pull_request')
        .set('X-GitHub-Delivery', randomUUID())
        .set(
          'X-Hub-Signature-256',
          `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
        )
        .send(raw)
        .expect((r) => expect([200, 202]).toContain(r.status));
      const msg = await prisma.outboxEvent.findFirstOrThrow({
        where: { type: 'github.event.received' },
      });
      await dispatcher.dispatchBatch();
      await until(async () => (await row(msg.id)).status === 'COMPLETED');
      const effects = async () => ({
        events: await prisma.gitHubEvent.findMany({ select: { id: true, status: true } }),
        links: await prisma.taskGitHubLink.count(),
        history: await prisma.taskHistory.count({ where: { taskId: task.id, field: 'status' } }),
      });
      const once = await effects();
      expect(once.events).toEqual([expect.objectContaining({ status: 'PROCESSED' })]);
      expect(once.links).toBe(1);
      expect(once.history).toBe(1); // the merge moved the task once

      await loseRedis();
      expect(await recover()).toBe(0); // finished: not repeated
      await replay([msg.id]);
      expect(await effects()).toEqual(once); // handled again: the event row says PROCESSED, no new effect
    });

    it('workflow executions', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Flow');
      await prisma.workflow.deleteMany();
      const wf = await prisma.workflow.create({
        data: {
          organizationId: w.org.id,
          workspaceId: w.workspace.id,
          name: 'Recovery flow',
          enabled: true,
          triggerType: 'task.created',
          trigger: { type: 'task.created' },
          conditions: [],
          actions: [{ type: 'task.add_comment', text: 'Hello' }],
          createdById: w.admin.id,
        } as never,
      });
      await prisma.outboxEvent.deleteMany();
      worker.start();
      const task = await mkTask(w.member, w.org.id, project.id, {});
      const settle = async () => {
        for (let i = 0; i < 20; i++) {
          await dispatcher.dispatchBatch();
          await sleep(100);
        }
      };
      await settle();
      const rows = await prisma.outboxEvent.findMany();
      expect(rows.every((r) => r.status === 'COMPLETED')).toBe(true);
      const effects = async () => ({
        executions: await prisma.workflowExecution.count({ where: { workflowId: wf.id } }),
        comments: await prisma.taskComment.count({ where: { taskId: task.id } }),
      });
      const once = await effects();
      expect(once).toEqual({ executions: 1, comments: 1 });

      await loseRedis();
      expect(await recover()).toBe(0); // everything finished: nothing is repeated
      // Every message of the chain (the task event and the execution job) lost its worker at the end.
      await replay(rows.map((r) => r.id));
      await settle();
      expect(await effects()).toEqual(once); // still one execution and one comment
      expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
    });
  });
});
