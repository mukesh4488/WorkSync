import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { MaintenanceLockError, MaintenanceLockLostError } from '../src/errors';
import { silentLogger } from '../src/log';
import {
  acquireMaintenanceLock,
  holdingMaintenanceLock,
  type LockTimings,
} from '../src/maintenance-lock';
import { connectionEnv } from '../src/postgres';
import {
  backendPids,
  createDatabase,
  dropDatabase,
  holdLockExternally,
  lockHolders,
  lockIsFree,
  serverConnection,
  sleepMs,
  sql,
  terminateSessions,
  until,
} from './helpers';

/**
 * The backup tool's maintenance lock against a REAL PostgreSQL and the real psql program (ADR-041,
 * decision 11(a)). Nothing here is mocked: the lock is a session in the database, so what is proved is
 * what the database does. Every database used is created here and dropped at the end.
 */
const DB = 'worksync_lock_holder';
const APP = 'worksync-backup-lock';
const FAST: Partial<LockTimings> = { pollMs: 100, heartbeatMs: 150, staleMs: 1500, closeMs: 3000 };

const psql = () => ({ bin: 'psql', env: connectionEnv({ ...serverConnection(), database: DB }) });
const take = (waitMs = 0, timings: Partial<LockTimings> = FAST) =>
  acquireMaintenanceLock(psql(), { waitMs, log: silentLogger, timings });

beforeAll(() => createDatabase(DB));
afterAll(() => dropDatabase(DB));

describe('taking, holding and releasing the lock (real PostgreSQL)', () => {
  it('holds the lock on a dedicated psql session until release, and the lock is free the moment release returns', async () => {
    expect(lockIsFree(DB)).toBe(true);
    const lock = await take();
    expect(lockHolders(DB)).toEqual([APP]); // one holder, and it is our session
    expect(lockIsFree(DB)).toBe(false); // nobody else can take it
    await lock.release();
    expect(lockHolders(DB)).toEqual([]);
    expect(lockIsFree(DB)).toBe(true);
  });

  it('the key is the database-computed hash the application also uses: the lock shows in pg_locks under it', async () => {
    const lock = await take();
    try {
      expect(
        sql(
          DB,
          `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1
             AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('worksync:maintenance', 0)`,
        ),
      ).toBe('1');
    } finally {
      await lock.release();
    }
  });

  it('keeps holding it for the whole operation: the heartbeat runs and nobody else gets it', async () => {
    const lock = await take(0, { ...FAST, heartbeatMs: 100 });
    try {
      for (let i = 0; i < 12; i++) {
        await sleepMs(100); // 1.2 s, several heartbeats
        lock.assertHeld();
        expect(lockIsFree(DB)).toBe(false);
      }
      expect(lock.signal.aborted).toBe(false);
    } finally {
      await lock.release();
    }
  });

  it('release is safe to call twice, and a released lock reports itself released', async () => {
    const lock = await take();
    await lock.release();
    await expect(lock.release()).resolves.toBeUndefined();
    expect(() => lock.assertHeld()).toThrow(MaintenanceLockLostError);
  });

  it('the session is not named pg_dump or pg_restore (those names mean "a backup or restore is running")', async () => {
    const lock = await take();
    try {
      expect(backendPids(DB, APP)).toHaveLength(1);
      expect(backendPids(DB, 'pg_dump')).toEqual([]);
      expect(backendPids(DB, 'pg_restore')).toEqual([]);
    } finally {
      await lock.release();
    }
  });
});

describe('contention (real PostgreSQL)', () => {
  it('fails at once with a clear error when somebody else holds it and no wait is allowed', async () => {
    const other = await holdLockExternally(DB);
    try {
      const started = Date.now();
      await expect(take(0)).rejects.toThrow(MaintenanceLockError);
      await expect(take(0)).rejects.toThrow(/held by another maintenance operation/);
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      await other.release();
    }
    expect(lockIsFree(DB)).toBe(true); // the failed attempts left nothing behind
  });

  it('waits for the bounded time, then fails loudly (not at once, not forever)', async () => {
    const other = await holdLockExternally(DB);
    try {
      const started = Date.now();
      await expect(take(1200)).rejects.toThrow(/waited/);
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(900);
      expect(took).toBeLessThan(6000);
    } finally {
      await other.release();
    }
  });

  it('gets the lock as soon as the other holder lets go, within the wait', async () => {
    const other = await holdLockExternally(DB);
    const release = sleepMs(500).then(() => other.release());
    const started = Date.now();
    const lock = await take(10_000);
    try {
      expect(Date.now() - started).toBeGreaterThanOrEqual(400);
      expect(lockHolders(DB)).toEqual([APP]);
    } finally {
      await lock.release();
      await release;
    }
  });

  it('exactly one of many simultaneous attempts wins (separate processes, no wait)', async () => {
    for (let round = 0; round < 3; round++) {
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => take(0)));
      const winners = results.filter((r) => r.status === 'fulfilled');
      expect(winners).toHaveLength(1);
      for (const r of results)
        if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(MaintenanceLockError);
      for (const w of winners)
        await (w as PromiseFulfilledResult<{ release(): Promise<void> }>).value.release();
      expect(lockIsFree(DB)).toBe(true);
    }
  });

  it('two operations can never be inside the critical section together (mutual exclusion over time)', async () => {
    const log: string[] = [];
    let inside = 0;
    let overlapped = false;
    const worker = async (name: string) => {
      for (let i = 0; i < 3; i++) {
        const lock = await take(30_000, { ...FAST, pollMs: 20 });
        try {
          inside += 1;
          if (inside > 1) overlapped = true;
          log.push(`${name}:in`);
          await sleepMs(60);
          log.push(`${name}:out`);
          inside -= 1;
        } finally {
          await lock.release();
        }
      }
    };
    await Promise.all(['a', 'b', 'c', 'd'].map(worker));
    expect(overlapped).toBe(false);
    expect(log).toHaveLength(24);
    // strictly alternating in/out, always by the same worker
    for (let i = 0; i < log.length; i += 2) {
      expect(log[i]!.endsWith(':in')).toBe(true);
      expect(log[i + 1]).toBe(`${log[i]!.split(':')[0]}:out`);
    }
  });
});

describe('what an unknown state does (real PostgreSQL, real failures)', () => {
  it('an unreachable database is "unknown", never "free": it throws and holds nothing', async () => {
    const bad = { bin: 'psql', env: { ...psql().env, PGPORT: '1', PGCONNECT_TIMEOUT: '3' } };
    await expect(
      acquireMaintenanceLock(bad, {
        waitMs: 0,
        log: silentLogger,
        timings: { ...FAST, connectMs: 8000 },
      }),
    ).rejects.toThrow(/state unknown/);
  });

  it('a wrong password is "unknown" too', async () => {
    const bad = { bin: 'psql', env: { ...psql().env, PGPASSWORD: 'wrong-password-for-test' } };
    // trust authentication on a local server would accept it: only assert it never claims the lock when refused
    const attempt = await acquireMaintenanceLock(bad, {
      waitMs: 0,
      log: silentLogger,
      timings: FAST,
    }).then(
      (lock) => ({ lock }),
      (error: unknown) => ({ error }),
    );
    if ('lock' in attempt) {
      await attempt.lock.release(); // the server does not check passwords here (trust): nothing to prove
    } else {
      expect(attempt.error).toBeInstanceOf(MaintenanceLockError);
      expect(lockIsFree(DB)).toBe(true);
    }
  });

  it('a missing psql program is "unknown": it throws', async () => {
    await expect(
      acquireMaintenanceLock(
        { bin: '/nonexistent/psql', env: psql().env },
        { waitMs: 0, log: silentLogger, timings: FAST },
      ),
    ).rejects.toThrow(MaintenanceLockError);
  });

  it('a database that does not exist is "unknown"', async () => {
    const bad = { bin: 'psql', env: { ...psql().env, PGDATABASE: 'worksync_lock_does_not_exist' } };
    await expect(
      acquireMaintenanceLock(bad, { waitMs: 0, log: silentLogger, timings: FAST }),
    ).rejects.toThrow(/state unknown/);
  });
});

describe('losing the lock while holding it (real PostgreSQL)', () => {
  it('when the session is terminated, the lock counts as lost within a heartbeat: signal aborted, lost rejects, assertHeld throws', async () => {
    const lock = await take();
    expect(terminateSessions(DB, APP)).toBe(1);
    await expect(lock.lost).rejects.toBeInstanceOf(MaintenanceLockLostError);
    expect(lock.signal.aborted).toBe(true);
    expect(lock.signal.reason).toBeInstanceOf(MaintenanceLockLostError);
    expect(() => lock.assertHeld()).toThrow(MaintenanceLockLostError);
    expect(lockIsFree(DB)).toBe(true); // the database released it when the session ended
    await expect(lock.release()).resolves.toBeUndefined(); // never throws
  });

  it('when the database stops answering (the backend is frozen), the lock counts as lost after the stale time, not held forever', async () => {
    const lock = await take(0, { ...FAST, heartbeatMs: 100, staleMs: 700 });
    const [pid] = backendPids(DB, APP);
    expect(pid).toBeGreaterThan(0);
    process.kill(pid!, 'SIGSTOP');
    try {
      const started = Date.now();
      // Bounded, so that a lock that is never noticed as lost fails here (and the `finally` below runs)
      // instead of hanging the test while a database backend stays frozen.
      const gaveUp = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('the lost lock was not noticed within 5 s')), 5000),
      );
      await expect(Promise.race([lock.lost, gaveUp])).rejects.toBeInstanceOf(
        MaintenanceLockLostError,
      );
      expect(Date.now() - started).toBeLessThan(5000);
      expect(lock.signal.aborted).toBe(true);
      expect(() => lock.assertHeld()).toThrow(MaintenanceLockLostError);
    } finally {
      process.kill(pid!, 'SIGCONT'); // always: never leave a database backend frozen
    }
    await lock.release();
    await until(() => lockIsFree(DB), 5000, 'the frozen session to end and free the lock');
  });
});

describe('no stale lock after a crash (real PostgreSQL)', () => {
  it('when the process that holds the lock is killed, psql reads end of input and the database frees the lock', async () => {
    // Run the REAL module in a child process, then kill that process with SIGKILL (no cleanup runs).
    const dir = mkdtempSync(join(tmpdir(), 'worksync-lock-crash-'));
    try {
      for (const file of ['maintenance-lock', 'errors', 'log']) {
        const out = ts.transpileModule(
          readFileSync(join(__dirname, '../src', `${file}.ts`), 'utf8'),
          {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
          },
        );
        writeFileSync(join(dir, `${file}.js`), out.outputText);
      }
      writeFileSync(
        join(dir, 'holder.js'),
        `const { acquireMaintenanceLock } = require('./maintenance-lock');
         const log = { info() {}, warn() {}, error() {} };
         acquireMaintenanceLock({ bin: 'psql', env: process.env }, { waitMs: 0, log }).then(
           () => { process.stdout.write('HELD\\n'); setInterval(() => {}, 1000); },
           (e) => { process.stderr.write(String(e)); process.exit(1); });`,
      );
      const child = spawn('node', [join(dir, 'holder.js')], {
        env: { ...process.env, ...connectionEnv({ ...serverConnection(), database: DB }) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await new Promise<void>((resolve, reject) => {
        child.stdout!.on('data', (c: Buffer) => c.toString().includes('HELD') && resolve());
        child.once('close', () => reject(new Error('the holder process ended early')));
      });
      expect(lockIsFree(DB)).toBe(false);
      child.kill('SIGKILL'); // a crash: no finally block, no exit handler
      await until(() => lockIsFree(DB), 8000, 'the lock to be freed after the holder was killed');
      expect(lockHolders(DB)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('holdingMaintenanceLock (real PostgreSQL)', () => {
  it('releases on success, and returns the work result', async () => {
    const lock = await take();
    await expect(holdingMaintenanceLock(lock, async () => 42)).resolves.toBe(42);
    expect(lockIsFree(DB)).toBe(true);
  });

  it('releases when the work fails, and the work error is the one that surfaces', async () => {
    const lock = await take();
    await expect(
      holdingMaintenanceLock(lock, async () => {
        throw new Error('the work failed');
      }),
    ).rejects.toThrow('the work failed');
    expect(lockIsFree(DB)).toBe(true);
  });

  it('holds the lock while the work runs (nobody else can take it meanwhile)', async () => {
    const lock = await take();
    let freeDuringWork: boolean | undefined;
    await holdingMaintenanceLock(lock, async () => {
      await sleepMs(300);
      freeDuringWork = lockIsFree(DB);
    });
    expect(freeDuringWork).toBe(false);
    expect(lockIsFree(DB)).toBe(true);
  });

  it('stops the work and fails when the lock is lost while the work runs, and tells the work to stop', async () => {
    const lock = await take();
    let signalSeen: AbortSignal | undefined;
    const result = holdingMaintenanceLock(lock, async (signal) => {
      signalSeen = signal;
      terminateSessions(DB, APP); // the session dies while the work is running
      await new Promise((resolve) => setTimeout(resolve, 30_000).unref()); // the work would run for a long time
    });
    await expect(result).rejects.toBeInstanceOf(MaintenanceLockLostError);
    expect(signalSeen?.aborted).toBe(true);
    expect(lockIsFree(DB)).toBe(true);
  });
});
