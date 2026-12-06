import { evaluateWorkerHealth, type WorkerHealthInput } from './worker-health';

const base: WorkerHealthInput = {
  databaseUp: true,
  redisUp: true,
  queueWorkerRunning: true,
  lastRoundAt: 1_000_000,
  startedAt: 900_000,
  now: 1_005_000,
  maxQuietMs: 30_000,
};

describe('worker health', () => {
  it('is ok when everything answers and the dispatcher worked recently', () => {
    const h = evaluateWorkerHealth(base);
    expect(h.status).toBe('ok');
    expect(h.checks).toEqual({
      database: 'up',
      redis: 'up',
      queueWorker: 'running',
      dispatcher: 'active',
    });
    expect(h.lastDispatchAgoMs).toBe(5_000);
  });

  it('never reports a negative age when a round finishes after the clock was read', () => {
    expect(evaluateWorkerHealth({ ...base, lastRoundAt: base.now + 1_500 }).lastDispatchAgoMs).toBe(
      0,
    );
  });

  it.each([
    ['the database is down', { databaseUp: false }, 'database', 'down'],
    ['Redis is down', { redisUp: false }, 'redis', 'down'],
    ['the queue worker is not running', { queueWorkerRunning: false }, 'queueWorker', 'stopped'],
    ['the dispatcher has been quiet too long', { now: 1_031_000 }, 'dispatcher', 'stale'],
  ] as const)('is unavailable when %s', (_name, change, check, value) => {
    const h = evaluateWorkerHealth({ ...base, ...change });
    expect(h.status).toBe('unavailable');
    expect(h.checks[check]).toBe(value);
  });

  it('allows the quiet time exactly, and counts it from start-up before the first round', () => {
    expect(evaluateWorkerHealth({ ...base, now: 1_030_000 }).status).toBe('ok');
    const fresh = { ...base, lastRoundAt: null, startedAt: 1_000_000 };
    expect(evaluateWorkerHealth({ ...fresh, now: 1_020_000 }).status).toBe('ok');
    expect(evaluateWorkerHealth({ ...fresh, now: 1_031_000 }).checks.dispatcher).toBe('stale');
    expect(evaluateWorkerHealth(fresh).lastDispatchAgoMs).toBeNull();
  });
});
