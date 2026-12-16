/**
 * The maintenance lock of ADR-041, decision 11(a), the backup tool's side (step S4).
 *
 * ONE session-level advisory lock, `hashtextextended('worksync:maintenance', 0)`, lives in the protected
 * database itself (the key is hashed BY THE DATABASE, so this tool and the application cannot disagree on
 * it). A backup holds it while it reads the database, a restore while it writes it, and the application's
 * retention `apply` run holds it while it deletes (`apps/api/src/retention/maintenance-lock.ts`). It is
 * exclusive: the three never act on the same database at once.
 *
 * WHY A `psql` SESSION. This tool talks to PostgreSQL only through the client programs the image already
 * has (pg_dump, pg_restore, psql); it has no database driver, and a driver would be a new dependency in a
 * hardened image. A `psql` process kept open on a pipe IS a dedicated connection, and it is the lock's
 * whole life: the lock exists exactly as long as that process (that session) does.
 *
 * HOW IT STAYS HELD, AND WHAT HAPPENS WHEN IT CANNOT. Statements are sent on the pipe and the answers
 * read back. After taking the lock a HEARTBEAT asks the database, every few seconds and on the same
 * session, whether this session still holds the lock (`pg_locks`). If the session dies, if the database
 * says "no", or if no answer comes in time, the lock is treated as LOST: `signal` is aborted (callers stop
 * `pg_dump` / `pg_restore`), `assertHeld()` throws, `lost` rejects. Nothing is ever assumed to be held.
 *
 * NO STALE LOCK. There is deliberately NO `\watch` loop: a `psql` that loops by itself would keep the lock
 * after this process was killed. Here `psql` only ever executes what arrives on its pipe, so when this
 * process dies the pipe closes, `psql` reads end-of-file and exits, and the database releases the lock.
 * `release()` unlocks explicitly and waits for the answer, so the lock is free when it returns.
 *
 * Waiting: the backup tool WAITS for the lock for a bounded time (retention, which holds it only for the
 * seconds a prune takes, never waits), then fails loudly.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { MaintenanceLockError, MaintenanceLockLostError } from './errors';
import type { Logger } from './log';

/** The lock's name; the same string, hashed in the database, as the application's `MAINTENANCE_LOCK_NAME`. */
export const MAINTENANCE_LOCK_NAME = 'worksync:maintenance';

const KEY = `hashtextextended('${MAINTENANCE_LOCK_NAME}', 0)`;
const TRY_SQL = `SELECT 'LOCK ' || pg_try_advisory_lock(${KEY})::text;`;
const UNLOCK_SQL = `SELECT 'UNLOCK ' || pg_advisory_unlock(${KEY})::text;`;
// Does THIS session hold the lock, exclusively, now? (classid and objid are the two halves of the key.)
const HELD_SQL = `SELECT 'HELD ' || EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND mode = 'ExclusiveLock' AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = ${KEY})::text;`;

/** A lock this process holds. */
export interface MaintenanceLock {
  /** Aborted, with a MaintenanceLockLostError as its reason, as soon as the lock is no longer certain to be held. */
  readonly signal: AbortSignal;
  /** Rejects (never resolves) with MaintenanceLockLostError when the lock is lost. */
  readonly lost: Promise<never>;
  /** Throws MaintenanceLockLostError if the lock has been lost. */
  assertHeld(): void;
  /** Unlocks, closes the session and waits for it. Safe to call twice; never throws. */
  release(): Promise<void>;
}

export interface LockTimings {
  /** Between attempts while the lock is held by somebody else. */
  pollMs: number;
  /** Between checks that the lock is still held. */
  heartbeatMs: number;
  /** How long an answer may take (a heartbeat, an unlock) before the lock counts as lost. */
  staleMs: number;
  /** How long the first answer may take: it includes opening the connection. */
  connectMs: number;
  /** How long closing the session may take before the process is killed. */
  closeMs: number;
}

export const DEFAULT_TIMINGS: LockTimings = {
  pollMs: 2_000,
  heartbeatMs: 3_000,
  staleMs: 15_000,
  connectMs: 30_000,
  closeMs: 5_000,
};

export interface AcquireOptions {
  /** How long to wait for a lock somebody else holds. 0 means try once. */
  waitMs: number;
  log: Logger;
  timings?: Partial<LockTimings>;
}

/** What a `psql` session on a pipe looks like: lines out, statements in, an end. */
class Session {
  private readonly lines: string[] = [];
  private readonly waiters: {
    prefix: string;
    resolve: (line: string) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }[] = [];
  private buffer = '';
  private readonly stderr: Buffer[] = [];
  private closedWith: Error | undefined;
  private readonly closeListeners: (() => void)[] = [];
  readonly closed: Promise<void>;

  constructor(readonly child: ChildProcess) {
    child.stdout!.on('data', (chunk: Buffer) => this.onData(chunk.toString('utf8')));
    child.stderr!.on('data', (chunk: Buffer) => {
      this.stderr.push(chunk);
      if (this.stderr.length > 20) this.stderr.shift();
    });
    child.stdin!.on('error', () => undefined); // the exit tells the story
    this.closed = new Promise<void>((resolve) => {
      let finished = false;
      const finish = (error: Error) => {
        if (finished) return;
        finished = true;
        this.closedWith = error;
        for (const waiter of this.waiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(error);
        }
        for (const listener of this.closeListeners) listener();
        resolve();
      };
      child.once('error', (error) => finish(new Error(`psql could not start: ${error.message}`)));
      child.once('close', (code, signal) => {
        const text = Buffer.concat(this.stderr)
          .toString('utf8')
          .trim()
          .split('\n')
          .slice(-3)
          .join(' | ');
        finish(new Error(`psql ended (${signal ?? `exit ${code}`})${text ? `: ${text}` : ''}`));
      });
    });
  }

  get alive(): boolean {
    return this.closedWith === undefined;
  }

  onClose(listener: () => void): void {
    if (this.closedWith) listener();
    else this.closeListeners.push(listener);
  }

  private onData(text: string): void {
    this.buffer += text;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      const waiter = this.waiters.findIndex((w) => line.startsWith(w.prefix));
      if (waiter >= 0) {
        const [w] = this.waiters.splice(waiter, 1);
        clearTimeout(w!.timer);
        w!.resolve(line);
      } else this.lines.push(line);
    }
  }

  send(sql: string): void {
    if (this.closedWith) throw this.closedWith;
    this.child.stdin!.write(sql + '\n');
  }

  /** The next line that starts with `prefix`. Rejects if the session ends or nothing comes in time. */
  expect(prefix: string, timeoutMs: number): Promise<string> {
    const queued = this.lines.findIndex((l) => l.startsWith(prefix));
    if (queued >= 0) return Promise.resolve(this.lines.splice(queued, 1)[0]!);
    if (this.closedWith) return Promise.reject(this.closedWith);
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const at = this.waiters.findIndex((w) => w.timer === timer);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(new Error(`no answer from the database within ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.push({ prefix, resolve, reject, timer });
    });
  }

  /** End of input: `psql` exits, and the database ends the session (and so releases the lock). */
  end(): void {
    this.child.stdin!.end();
  }

  /** Kills the process at once. */
  kill(): void {
    this.child.kill('SIGKILL');
  }
}

/**
 * Takes the maintenance lock through a `psql` session, waiting up to `waitMs` for it.
 *
 * Throws MaintenanceLockError when the lock is still held by somebody else after the wait, or when its
 * state cannot be determined (the database is unreachable, `psql` fails, no answer): either way the
 * caller must not go on, because the lock is not held.
 */
export async function acquireMaintenanceLock(
  psql: { bin: string; env: NodeJS.ProcessEnv },
  options: AcquireOptions,
): Promise<MaintenanceLock> {
  const timings: LockTimings = { ...DEFAULT_TIMINGS, ...options.timings };
  const { log } = options;
  const child = spawn(psql.bin, ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1'], {
    // application_name is not pg_dump / pg_restore: those names mean "a backup or restore is running".
    env: { ...psql.env, PGAPPNAME: 'worksync-backup-lock' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const session = new Session(child);
  // If this process ends, so does the session: never leave a lock behind.
  const killOnExit = () => session.kill();
  process.once('exit', killOnExit);
  const forget = () => process.removeListener('exit', killOnExit);

  const started = Date.now();
  const deadline = started + options.waitMs;
  try {
    for (let attempt = 1; ; attempt++) {
      session.send(TRY_SQL);
      const reply = await session.expect(
        'LOCK ',
        attempt === 1 ? timings.connectMs : timings.staleMs,
      );
      if (reply === 'LOCK true') break;
      if (reply !== 'LOCK false') throw new Error('an unexpected answer to the lock request');
      if (Date.now() + timings.pollMs > deadline) {
        throw new MaintenanceLockError(
          `the maintenance lock is held by another maintenance operation (a retention run, a backup or a restore); waited ${Math.round(
            (Date.now() - started) / 1000,
          )} s`,
        );
      }
      if (attempt === 1) {
        log.warn('the maintenance lock is held by another operation; waiting for it', {
          waitSeconds: Math.round(options.waitMs / 1000),
        });
      }
      await sleep(timings.pollMs);
    }
  } catch (error) {
    session.kill();
    await session.closed;
    forget();
    if (error instanceof MaintenanceLockError) throw error;
    throw new MaintenanceLockError(
      `the maintenance lock could not be taken (state unknown): ${(error as Error).message}`,
      { cause: error },
    );
  }

  // Held. From here the lock lives exactly as long as the session, and is checked.
  const controller = new AbortController();
  let lostError: MaintenanceLockLostError | undefined;
  let released = false;
  let rejectLost: (error: Error) => void = () => undefined;
  const lost = new Promise<never>((_, reject) => {
    rejectLost = reject;
  });
  lost.catch(() => undefined); // never an unhandled rejection; callers race it
  const lose = (reason: string, cause?: unknown) => {
    if (lostError || released) return;
    lostError = new MaintenanceLockLostError(`the maintenance lock was lost: ${reason}`, { cause });
    log.error('the maintenance lock was lost; stopping the operation that depends on it', {
      reason,
    });
    controller.abort(lostError);
    rejectLost(lostError);
    session.kill();
  };
  session.onClose(() => lose('its database connection ended'));
  log.info('maintenance lock taken', { waitedMs: Date.now() - started });

  const stopHeartbeat = new AbortController();
  // Not awaited by release(): a heartbeat waiting for a hung database must not hold release back.
  void (async () => {
    while (!released && !lostError) {
      try {
        await sleep(timings.heartbeatMs, undefined, { signal: stopHeartbeat.signal });
      } catch {
        return; // released
      }
      if (released || lostError) return;
      try {
        session.send(HELD_SQL);
        const answer = await session.expect('HELD ', timings.staleMs);
        if (answer !== 'HELD true') lose('the database says this session no longer holds it');
      } catch (error) {
        if (!released) lose('it could not be confirmed in time', error);
      }
    }
  })();

  return {
    signal: controller.signal,
    lost,
    assertHeld() {
      if (lostError) throw lostError;
      if (released) throw new MaintenanceLockLostError('the maintenance lock was already released');
    },
    async release() {
      if (released) return;
      released = true;
      stopHeartbeat.abort();
      if (!lostError && session.alive) {
        try {
          session.send(UNLOCK_SQL);
          await session.expect('UNLOCK ', timings.closeMs);
        } catch {
          // closing the session releases the lock anyway
        }
      }
      if (session.alive) session.end();
      const closed = await Promise.race([
        session.closed.then(() => true),
        sleep(timings.closeMs).then(() => false),
      ]);
      if (!closed) {
        session.kill();
        await session.closed;
      }
      forget();
      log.info('maintenance lock released', { heldMs: Date.now() - started });
    },
  };
}

/**
 * Runs `work` while holding `lock`, and gives the lock back on EVERY path (success, failure, a lost
 * lock). If the lock is lost while `work` runs, the result is MaintenanceLockLostError and `signal` has
 * already told `work` to stop its child processes; if it was lost in the very last moment, the success is
 * not reported either.
 */
export async function holdingMaintenanceLock<T>(
  lock: MaintenanceLock,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  // `work` gets its own signal: it fires when the lock is lost AND when the protected operation ends in any
  // way, so a child process (pg_dump, pg_restore) that nobody is reading any more cannot outlive the lock
  // and keep a database session open.
  const stop = new AbortController();
  const onLost = () => stop.abort(lock.signal.reason);
  if (lock.signal.aborted) onLost();
  else lock.signal.addEventListener('abort', onLost, { once: true });
  try {
    lock.assertHeld();
    const result = await Promise.race([work(stop.signal), lock.lost]);
    lock.assertHeld();
    return result;
  } finally {
    stop.abort(new Error('the protected operation ended'));
    lock.signal.removeEventListener('abort', onLost);
    await lock.release();
  }
}
