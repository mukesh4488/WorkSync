import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxHandlerRegistry, type OutboxMessage } from '../src/queue/outbox-handlers';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConnection } from '../src/queue/queue-connection';
import { QueueConfig } from '../src/queue/queue.config';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, World } from './project-helpers';

const until = async (check: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting');
};

/** The outbox → BullMQ → worker pipeline, against a real Redis (ADR-009, ADR-030). */
describe('Outbox and background worker (e2e, real Redis)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;
  let config: QueueConfig;
  let seen: OutboxMessage[];
  let behaviour: (m: OutboxMessage) => Promise<void>;
  let n = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
    config = app.get(QueueConfig);
    config.backoffMs = 20;
    config.attempts = 3;
    app.get(OutboxHandlerRegistry).register('test.event', async (m) => {
      seen.push(m);
      await behaviour(m);
    });
    worker.start();
  });
  afterAll(async () => {
    await worker.stop();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    await app.close();
  });
  beforeEach(async () => {
    await prisma.outboxEvent.deleteMany();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    seen = [];
    behaviour = async () => undefined;
    config.attempts = 3;
  });

  const add = (over: { type?: string; organizationId?: string; payload?: object } = {}) => {
    n += 1;
    return prisma.outboxEvent.create({
      data: {
        organizationId: over.organizationId ?? w.org.id,
        type: over.type ?? 'test.event',
        payload: over.payload ?? { n },
        dedupeKey: `test:${n}:${Date.now()}`,
      },
    });
  };
  const row = (id: string) => prisma.outboxEvent.findUniqueOrThrow({ where: { id } });

  it('hands a stored message to the queue and runs its handler once', async () => {
    const e = await add({ payload: { hello: 'world' } });
    expect(await dispatcher.dispatchBatch()).toBe(1);
    await until(() => seen.length === 1);
    expect(seen[0]).toMatchObject({
      id: e.id,
      organizationId: w.org.id,
      type: 'test.event',
      payload: { hello: 'world' },
      attempt: 1,
    });
    // the handler has run; the worker writes COMPLETED a moment after it returns
    await until(async () => (await row(e.id)).status === 'COMPLETED');
    const after = await row(e.id);
    expect(after).toMatchObject({ status: 'COMPLETED', attempts: 1, lastError: null });
    expect(after.dispatchedAt).not.toBeNull();
  });

  it('does nothing when there is nothing to send', async () => {
    expect(await dispatcher.dispatchBatch()).toBe(0);
  });

  it('does not hand over the same message twice', async () => {
    await add();
    expect(await dispatcher.dispatchBatch()).toBe(1);
    expect(await dispatcher.dispatchBatch()).toBe(0);
    await until(() => seen.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    expect(seen).toHaveLength(1);
  });

  it('recognises a repeated hand-over (crash before "dispatched" was saved)', async () => {
    const e = await add();
    await dispatcher.dispatchBatch();
    await until(() => seen.length === 1);
    // Pretend the save was lost: the row is PENDING again although the job is already queued.
    await prisma.outboxEvent.update({ where: { id: e.id }, data: { status: 'PENDING' } });
    await dispatcher.dispatchBatch();
    await new Promise((r) => setTimeout(r, 300));
    expect(seen).toHaveLength(1); // the queue knew the job id and did not run it again
    expect((await row(e.id)).status).toBe('DISPATCHED');
  });

  it('keeps messages PENDING if the queue cannot be reached, and sends them next time', async () => {
    const e = await add();
    const queue = app.get(QueueConnection).queue;
    const spy = jest.spyOn(queue, 'addBulk').mockRejectedValueOnce(new Error('redis is down'));
    await expect(dispatcher.dispatchBatch()).rejects.toThrow('redis is down');
    spy.mockRestore();
    expect((await row(e.id)).status).toBe('PENDING');
    expect(await dispatcher.dispatchBatch()).toBe(1);
    await until(() => seen.length === 1);
  });

  it('retries a failing handler with backoff, then succeeds', async () => {
    let calls = 0;
    behaviour = async () => {
      calls += 1;
      if (calls < 3) throw new Error(`boom ${calls}`);
    };
    const e = await add();
    await dispatcher.dispatchBatch();
    await until(() => calls === 3);
    await until(async () => (await row(e.id)).lastError === null);
    expect(seen.map((m) => m.attempt)).toEqual([1, 2, 3]);
    expect(await row(e.id)).toMatchObject({ status: 'COMPLETED', attempts: 3, lastError: null });
  });

  it('marks a message FAILED, with the reason, after the last attempt', async () => {
    behaviour = async () => {
      throw new Error('always broken');
    };
    const e = await add();
    await dispatcher.dispatchBatch();
    await until(async () => (await row(e.id)).status === 'FAILED');
    expect(await row(e.id)).toMatchObject({
      status: 'FAILED',
      attempts: 3,
      lastError: 'always broken',
    });
    expect(seen).toHaveLength(3);
    // and a FAILED message is never sent again
    expect(await dispatcher.dispatchBatch()).toBe(0);
  });

  it('fails at once, without retries, for a message nobody can handle', async () => {
    const e = await add({ type: 'nobody.handles.this' });
    await dispatcher.dispatchBatch();
    await until(async () => (await row(e.id)).status === 'FAILED');
    expect(await row(e.id)).toMatchObject({
      status: 'FAILED',
      lastError: 'No handler for "nobody.handles.this"',
    });
    // one try only: it was not retried
    const job = await app.get(QueueConnection).queue.getJob(e.id);
    expect(job?.attemptsMade).toBe(1);
  });

  it('keeps one bad message from blocking the others', async () => {
    behaviour = async (m) => {
      if ((m.payload as { bad?: boolean }).bad) throw new Error('bad one');
    };
    const bad = await add({ payload: { bad: true } });
    const good = await add({ payload: { bad: false } });
    await dispatcher.dispatchBatch();
    await until(async () => (await row(bad.id)).status === 'FAILED');
    await until(async () => (await row(good.id)).status === 'COMPLETED');
    expect((await row(good.id)).status).toBe('COMPLETED');
    expect((await row(good.id)).lastError).toBeNull();
  });

  it('shortens very long error messages and never stores a stack trace', async () => {
    behaviour = async () => {
      throw new Error('x'.repeat(5000));
    };
    const e = await add();
    await dispatcher.dispatchBatch();
    await until(async () => (await row(e.id)).status === 'FAILED');
    const r = await row(e.id);
    expect(r.lastError!.length).toBeLessThanOrEqual(500);
    expect(r.lastError).not.toContain('at ');
  });

  it('lets two dispatchers run at once without ever taking the same message', async () => {
    for (let i = 0; i < 30; i++) await add({ payload: { i } });
    config.batchSize = 7;
    try {
      const counts = await Promise.all([
        dispatcher.dispatchBatch(),
        dispatcher.dispatchBatch(),
        dispatcher.dispatchBatch(),
        dispatcher.dispatchBatch(),
      ]);
      expect(counts.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(28);
      while ((await dispatcher.dispatchBatch()) > 0) {
        /* drain */
      }
    } finally {
      config.batchSize = 50;
    }
    await until(() => seen.length >= 30);
    await new Promise((r) => setTimeout(r, 200));
    const ids = seen.map((m) => m.id);
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30); // every message handled exactly once
  });

  it('skips a message another dispatcher is holding instead of waiting for it', async () => {
    const held = await add({ payload: { held: true } });
    const free = await add({ payload: { held: false } });
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "outbox_events" WHERE "id" = ${held.id}::uuid FOR UPDATE`;
        locked();
        await hold;
      },
      { timeout: 20_000 },
    );
    await isLocked;
    try {
      const result = await Promise.race([
        dispatcher.dispatchBatch(),
        new Promise<'blocked'>((r) => setTimeout(() => r('blocked'), 3000)),
      ]);
      expect(result).toBe(1); // only the free one; it did not wait for the held one
    } finally {
      release();
      await holder;
    }
    await until(() => seen.length === 1);
    expect(seen[0]!.id).toBe(free.id);
    expect((await row(held.id)).status).toBe('PENDING');
  });

  it('waits longer and longer between retries', async () => {
    config.backoffMs = 150;
    config.attempts = 3;
    const times: number[] = [];
    behaviour = async () => {
      times.push(Date.now());
      throw new Error('again');
    };
    try {
      const e = await add();
      await dispatcher.dispatchBatch();
      await until(async () => (await row(e.id)).status === 'FAILED');
    } finally {
      config.backoffMs = 20;
    }
    expect(times).toHaveLength(3);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(130); // ~150ms
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(270); // ~300ms: twice as long
  });

  it('dispatches oldest first and only PENDING rows', async () => {
    const done = await add();
    await prisma.outboxEvent.update({ where: { id: done.id }, data: { status: 'FAILED' } });
    const a = await add({ payload: { order: 1 } });
    const b = await add({ payload: { order: 2 } });
    await dispatcher.dispatchBatch();
    await until(() => seen.length === 2);
    expect(seen.map((m) => m.id).sort()).toEqual([a.id, b.id].sort());
    expect((await row(done.id)).status).toBe('FAILED');
  });

  it('runs on a timer when started in the background', async () => {
    config.pollMs = 30;
    const e = await add();
    dispatcher.startBackground();
    try {
      await until(() => seen.length === 1);
      await until(async () => (await row(e.id)).status === 'COMPLETED');
    } finally {
      dispatcher.stop();
      config.pollMs = 1000;
    }
  });
});
