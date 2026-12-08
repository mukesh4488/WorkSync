import { isHealthy, lastSlot, nextSlot, runDaemon, withDeadline, type DaemonState } from './daemon';
import { silentLogger } from './log';

const d = (iso: string) => new Date(iso);

describe('schedule arithmetic', () => {
  it('finds the last and next 02:30 UTC slot', () => {
    expect(lastSlot(d('2026-12-07T10:00:00Z'), 2, 30).toISOString()).toBe(
      '2026-12-07T02:30:00.000Z',
    );
    expect(lastSlot(d('2026-12-07T01:00:00Z'), 2, 30).toISOString()).toBe(
      '2026-12-06T02:30:00.000Z',
    );
    expect(nextSlot(d('2026-12-07T10:00:00Z'), 2, 30).toISOString()).toBe(
      '2026-12-08T02:30:00.000Z',
    );
    expect(nextSlot(d('2026-12-07T02:30:00Z'), 2, 30).toISOString()).toBe(
      '2026-12-08T02:30:00.000Z',
    );
    expect(nextSlot(d('2026-12-31T23:00:00Z'), 2, 30).toISOString()).toBe(
      '2027-01-01T02:30:00.000Z',
    );
  });
});

function simulate(start: string, latest: Date | null, failures: number[], runs: number) {
  let clock = d(start).getTime();
  const log: string[] = [];
  let attempts = 0;
  let stop = false;
  const done = runDaemon({
    hour: 2,
    minute: 30,
    retryMinutes: 60,
    latestBackupAt: async () => latest,
    run: async () => {
      attempts += 1;
      log.push(`${new Date(clock).toISOString()} ${failures.includes(attempts) ? 'fail' : 'ok'}`);
      if (failures.includes(attempts)) throw new Error('offsite down');
      if (log.filter((l) => l.endsWith('ok')).length >= runs) stop = true;
      return `id${attempts}`;
    },
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
    },
    saveState: () => undefined,
    log: silentLogger,
    stopped: () => stop,
  });
  return done.then(() => log);
}

describe('daemon', () => {
  it('backs up at once when there is no backup, then waits for the next slot', async () => {
    const log = await simulate('2026-12-07T10:00:00Z', null, [], 2);
    expect(log).toEqual(['2026-12-07T10:00:00.000Z ok', '2026-12-08T02:30:00.000Z ok']);
  });
  it('does nothing until the slot when the last backup is recent enough', async () => {
    const log = await simulate('2026-12-07T10:00:00Z', d('2026-12-07T02:31:00Z'), [], 1);
    expect(log).toEqual(['2026-12-08T02:30:00.000Z ok']);
  });
  it("catches up after downtime: yesterday's backup, started after today's slot", async () => {
    const log = await simulate('2026-12-07T03:00:00Z', d('2026-12-06T02:31:00Z'), [], 1);
    expect(log).toEqual(['2026-12-07T03:00:00.000Z ok']);
  });
  it('retries hourly after a failure until it works', async () => {
    const log = await simulate('2026-12-07T02:30:00Z', null, [1, 2], 1);
    expect(log).toEqual([
      '2026-12-07T02:30:00.000Z fail',
      '2026-12-07T03:30:00.000Z fail',
      '2026-12-07T04:30:00.000Z ok',
    ]);
  });
});

describe('health', () => {
  const state = (over: Partial<DaemonState>): DaemonState => ({
    startedAt: '2026-12-07T00:00:00Z',
    ...over,
  });
  it('is healthy with a recent success, or while a young process waits for its first run', () => {
    expect(
      isHealthy(state({ lastSuccessAt: '2026-12-07T02:30:00Z' }), d('2026-12-07T20:00:00Z'))
        .healthy,
    ).toBe(true);
    expect(isHealthy(state({}), d('2026-12-07T01:00:00Z')).healthy).toBe(true);
  });
  it('uses the same 26-hour limit as `status` unless configured, measured from the backup start', () => {
    const s = state({ lastSuccessAt: '2026-12-07T02:30:00Z' });
    expect(isHealthy(s, d('2026-12-08T04:20:00Z')).healthy).toBe(true); // 25.8 h
    expect(isHealthy(s, d('2026-12-08T04:40:00Z')).healthy).toBe(false); // 26.2 h
    expect(isHealthy(s, d('2026-12-08T04:40:00Z'), 30).healthy).toBe(true); // a looser, configured limit
  });
  it('a failing service cannot look healthy: two attempts in a row failing makes it unhealthy at once', () => {
    const recent = '2026-12-07T02:30:00Z';
    const now = d('2026-12-07T05:00:00Z'); // 2.5 h after the last success, well inside the age limit
    const one = isHealthy(
      state({ lastSuccessAt: recent, consecutiveFailures: 1, lastError: 'offsite down' }),
      now,
    );
    expect(one.healthy).toBe(true); // a failure that is being retried
    expect(one.reason).toContain('offsite down'); // but never silent
    const two = isHealthy(
      state({ lastSuccessAt: recent, consecutiveFailures: 2, lastError: 'offsite down' }),
      now,
    );
    expect(two.healthy).toBe(false);
    expect(two.reason).toContain('offsite down');
    expect(
      isHealthy(state({ lastSuccessAt: recent, consecutiveFailures: 2 }), now, 26, 120, 3).healthy,
    ).toBe(true); // the limit is configurable
    // and with no success at all, even inside the start-up grace period
    expect(
      isHealthy(state({ consecutiveFailures: 2, lastError: 'x' }), d('2026-12-07T00:30:00Z'))
        .healthy,
    ).toBe(false);
  });
  it('is unhealthy when the last success is older than the limit, or no success after the grace period', () => {
    expect(
      isHealthy(state({ lastSuccessAt: '2026-12-05T02:30:00Z' }), d('2026-12-07T20:00:00Z'))
        .healthy,
    ).toBe(false);
    const r = isHealthy(state({ lastError: 'offsite down' }), d('2026-12-07T05:00:00Z'));
    expect(r.healthy).toBe(false);
    expect(r.reason).toContain('offsite down');
  });
});

/**
 * The recovery point actually delivered, found by simulation instead of by argument. A backup counts
 * only once it has finished (its manifest is written last) and it holds the data as of when it
 * STARTED. The worst case is therefore the age of the newest finished backup at the moment just
 * before the next one finishes.
 */
function worstStaleness(options: {
  start: string;
  days: number;
  runMinutes: number;
  /** Backups that start inside one of these windows fail (offsite storage unavailable). */
  outages: Array<[string, string]>;
}) {
  const end = d(options.start).getTime() + options.days * 86_400_000;
  let clock = d(options.start).getTime();
  const windows = options.outages.map(([from, to]) => [d(from).getTime(), d(to).getTime()]);
  let latestSnapshot = clock; // a backup taken at the very start
  let worst = 0;
  let worstAt = 0;
  let stop = false;
  const failures: string[] = [];
  const finished = runDaemon({
    hour: 2,
    minute: 30,
    retryMinutes: 60,
    latestBackupAt: async () => new Date(latestSnapshot),
    run: async () => {
      const startedAt = clock;
      clock += options.runMinutes * 60_000;
      if (windows.some(([from, to]) => startedAt >= from! && startedAt < to!)) {
        failures.push(new Date(startedAt).toISOString());
        throw new Error('offsite storage unavailable');
      }
      // The new backup becomes usable now; until now the previous one was the recovery point.
      if (clock - latestSnapshot > worst) {
        worst = clock - latestSnapshot;
        worstAt = clock;
      }
      latestSnapshot = startedAt;
      if (clock >= end) stop = true;
      return 'ok';
    },
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
      if (clock >= end) stop = true;
    },
    saveState: () => undefined,
    log: silentLogger,
    stopped: () => stop,
  });
  return finished.then(() => ({
    worstHours: worst / 3_600_000,
    worstAt: new Date(worstAt).toISOString(),
    failures,
  }));
}

describe('recovery point (RPO) as delivered', () => {
  it('normal operation: never worse than 24 hours plus the backup duration', async () => {
    const result = await worstStaleness({
      start: '2026-12-07T10:00:00Z',
      days: 60,
      runMinutes: 20,
      outages: [],
    });
    expect(result.failures).toEqual([]);
    expect(result.worstHours).toBeCloseTo(24 + 20 / 60, 5);
  });

  it('a longer run lengthens it by exactly that much, still one backup per day', async () => {
    const result = await worstStaleness({
      start: '2026-12-07T10:00:00Z',
      days: 30,
      runMinutes: 150,
      outages: [],
    });
    expect(result.worstHours).toBeCloseTo(24 + 2.5, 5);
  });

  it('offsite storage down for 30 hours: the breach lasts the outage plus at most one retry cycle', async () => {
    // Outage 2026-12-10 02:00 -> 2026-12-11 08:00. The last good backup started 2026-12-09 02:30.
    // A failed attempt takes 20 min and the daemon then waits 60 min, so attempts start 80 min apart
    // from 02:30 on the 10th; the first one after 08:00 on the 11th starts 09:10 and ends 09:30.
    const result = await worstStaleness({
      start: '2026-12-05T10:00:00Z',
      days: 20,
      runMinutes: 20,
      outages: [['2026-12-10T02:00:00Z', '2026-12-11T08:00:00Z']],
    });
    expect(result.failures[0]).toBe('2026-12-10T02:30:00.000Z');
    expect(result.failures).toHaveLength(23);
    expect(result.worstAt).toBe('2026-12-11T09:30:00.000Z');
    expect(result.worstHours).toBeCloseTo(55, 5);
    const outageHours = 53.5; // from the last good start to the end of the outage
    expect(result.worstHours).toBeLessThanOrEqual(outageHours + 60 / 60 + 2 * (20 / 60));
  });

  it('after the outage it returns to one backup a day, with no pile-up of missed days', async () => {
    const result = await worstStaleness({
      start: '2026-12-05T10:00:00Z',
      days: 20,
      runMinutes: 20,
      outages: [['2026-12-10T02:00:00Z', '2026-12-14T08:00:00Z']],
    });
    // Four days down: one catch-up backup, then the normal rhythm (worst case back to 24 h + 20 min
    // for every later backup, so the single worst moment is the end of the outage).
    expect(result.worstAt).toBe('2026-12-14T09:30:00.000Z');
    expect(result.worstHours).toBeGreaterThan(24 * 5);
  });
});

describe('run deadline', () => {
  afterEach(() => jest.useRealTimers());

  it('calls onExpire when the work does not finish in time', async () => {
    jest.useFakeTimers();
    const expired = jest.fn();
    void withDeadline(new Promise<never>(() => undefined), 60_000, expired);
    jest.advanceTimersByTime(59_999);
    expect(expired).not.toHaveBeenCalled();
    jest.advanceTimersByTime(2);
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('returns the result and cancels the timer when the work finishes in time', async () => {
    jest.useFakeTimers();
    const expired = jest.fn();
    await expect(withDeadline(Promise.resolve('done'), 60_000, expired)).resolves.toBe('done');
    jest.advanceTimersByTime(120_000);
    expect(expired).not.toHaveBeenCalled();
  });

  it('passes a failure through and cancels the timer too', async () => {
    jest.useFakeTimers();
    const expired = jest.fn();
    await expect(withDeadline(Promise.reject(new Error('x')), 60_000, expired)).rejects.toThrow(
      'x',
    );
    jest.advanceTimersByTime(120_000);
    expect(expired).not.toHaveBeenCalled();
  });
});

describe('failure counting in the daemon', () => {
  function run(failures: number[], runs: number) {
    let clock = d('2026-12-07T02:30:00Z').getTime();
    const states: DaemonState[] = [];
    let attempts = 0;
    let stop = false;
    return runDaemon({
      hour: 2,
      minute: 30,
      retryMinutes: 60,
      latestBackupAt: async () => null,
      run: async () => {
        attempts += 1;
        if (failures.includes(attempts)) throw new Error('offsite down');
        if (attempts - failures.length >= runs) stop = true;
        return `id${attempts}`;
      },
      now: () => new Date(clock),
      sleep: async (ms) => {
        clock += ms;
      },
      saveState: (st) => states.push({ ...st }),
      log: silentLogger,
      stopped: () => stop,
    }).then(() => states);
  }
  it('counts failed attempts in a row, records the reason, and clears both on success', async () => {
    const states = await run([1, 2, 3], 1);
    const counts = states.map((s) => s.consecutiveFailures ?? 0);
    expect(Math.max(...counts)).toBe(3);
    const failing = states.find((s) => s.consecutiveFailures === 3)!;
    expect(failing.lastError).toBe('offsite down');
    expect(isHealthy(failing, d('2026-12-07T05:00:00Z')).healthy).toBe(false);
    const last = states[states.length - 1]!;
    expect(last.consecutiveFailures).toBeUndefined();
    expect(last.lastError).toBeUndefined();
    expect(isHealthy(last, d('2026-12-07T08:00:00Z')).healthy).toBe(true);
  });
});
