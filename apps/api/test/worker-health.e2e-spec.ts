import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConnection } from '../src/queue/queue-connection';
import { WorkerHealthServer } from '../src/queue/worker-health';
import { createTestApp } from './helpers';

const until = async (check: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting');
};

/** The background worker's health endpoint, against a real Redis and database (Phase 15). */
describe('Worker health endpoint (e2e, real Redis)', () => {
  let app: INestApplication;
  let health: WorkerHealthServer;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;

  beforeAll(async () => {
    app = await createTestApp();
    health = app.get(WorkerHealthServer);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
  });
  afterAll(async () => {
    dispatcher.stop();
    await app.close();
  });
  afterEach(() => jest.restoreAllMocks());

  const get = async (path = '/health') => {
    const res = await fetch(`http://127.0.0.1:${health.boundPort}${path}`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it('is unavailable before the worker has started (queue worker stopped)', async () => {
    const h = await health.check();
    expect(h.status).toBe('unavailable');
    expect(h.checks.queueWorker).toBe('stopped');
    expect(h.checks.database).toBe('up');
    expect(h.checks.redis).toBe('up');
  });

  it('answers 200 once the worker and dispatcher run, and 404 elsewhere', async () => {
    worker.start();
    dispatcher.startBackground();
    await until(() => dispatcher.lastRoundAt !== null);
    await until(async () => (await health.check()).status === 'ok');
    health.start(0); // any free port
    await until(() => health.boundPort !== null);

    const ok = await get();
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      service: 'worker',
      status: 'ok',
      checks: { database: 'up', redis: 'up', queueWorker: 'running', dispatcher: 'active' },
    });
    expect(typeof ok.body.lastDispatchAgoMs).toBe('number');
    expect((await get('/anything')).status).toBe(404);
    expect(
      (await fetch(`http://127.0.0.1:${health.boundPort}/health`, { method: 'POST' })).status,
    ).toBe(404);
  });

  it('answers 503 when the database stops answering', async () => {
    jest.spyOn(app.get(PrismaService), '$queryRaw').mockRejectedValue(new Error('db down'));
    const res = await get();
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'unavailable', checks: { database: 'down' } });
  });

  it('answers 503 when Redis stops answering', async () => {
    jest.spyOn(app.get(QueueConnection), 'ping').mockResolvedValue(false);
    const res = await get();
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'unavailable', checks: { redis: 'down' } });
  });

  it('answers 503 when the dispatcher has gone quiet', async () => {
    const h = await health.check(Date.now() + 10 * 60_000);
    expect(h.status).toBe('unavailable');
    expect(h.checks.dispatcher).toBe('stale');
  });

  it('really pings Redis (ping is false without a reachable Redis)', async () => {
    expect(await app.get(QueueConnection).ping()).toBe(true);
  });
});
