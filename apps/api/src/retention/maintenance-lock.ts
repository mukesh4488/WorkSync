import { Client } from 'pg';

/**
 * The advisory locks of ADR-041, decision 11(a), retention's side (steps S4 and S4R).
 *
 * TWO LOCKS, one purpose: a backup, a restore, a drill and a prune never act on the same database at once.
 *
 *  1. THE SHARED KEY, `hashtextextended('worksync:maintenance', 0)` (MAINTENANCE_LOCK_NAME). The backup
 *     tool (`apps/backup/src/maintenance-lock.ts`) holds it as a SESSION lock for `pg_dump` / `pg_restore`.
 *     Retention does NOT hold it as a session lock: it takes it as a TRANSACTION-scoped try-lock inside
 *     every delete batch, in the very transaction that deletes (`outbox-prune.ts`). PostgreSQL releases a
 *     transaction lock only when that transaction commits or rolls back, so a batch can never delete
 *     while a backup or restore holds the key, and a backup can never start while a batch is open. A
 *     session lock on ANOTHER connection (what step S4 first did) cannot give that: it dies with its own
 *     connection, whatever the delete connection is doing (shown with real sessions in the S4R evidence).
 *  2. THE RUN KEY, `hashtextextended('worksync:retention-run', 0)` (RETENTION_RUN_LOCK_NAME), the lock this
 *     file takes. It is a SESSION lock on a dedicated connection held for a whole `apply` run, so that two
 *     retention runs cannot overlap (the run cap would not hold) and a run owns its audit entries. It is a
 *     different key on purpose: a session lock and a transaction lock on the SAME key block each other even
 *     from the same process, so the run could not take it and then delete.
 *
 * Lock order, always: the run key (session, once per run), then the shared key (transaction, a try, once per
 * batch), then row locks. The backup tool takes only the shared key. Retention never WAITS for either key,
 * so there is no cycle and no deadlock.
 *
 * HOW THE RUN KEY STAYS HELD. It belongs to a DEDICATED connection that this file opens and nothing else
 * uses: not the shared Prisma pool, whose connections are lent out and recycled (a session lock taken on a
 * pooled connection would stay behind, held by nobody, after the connection went back to the pool). The
 * lock lasts exactly as long as that connection does, and the DATABASE releases it when the connection
 * ends, however it ends: a crash, a kill, a network failure, a server restart all leave no stale lock.
 *
 * FAIL CLOSED. "Held" is only ever believed after asking the database. `assertHeld()` is a round trip on
 * the lock's own connection that asks `pg_locks` whether this very session still holds the lock; if the
 * connection broke, if the answer does not come in time, or if the answer is "no", it throws, and a caller
 * that cannot confirm the lock does not delete anything. A connection that cannot be opened or a lock
 * that cannot be queried is "unknown", never "free": it throws, it does not return `{ acquired: false }`
 * (which means only "somebody else holds it"). Note what this lock no longer decides: whether a batch may
 * delete next to a backup. That is decided inside the batch, by the shared key, atomically.
 *
 * The retention side never WAITS for a lock: it tries once and the run is skipped if it is taken (the
 * next run takes it). Only the backup tool waits, for a bounded time.
 */

/**
 * The SHARED lock's name, the one the backup tool holds. Everyone hashes it IN THE DATABASE, so they cannot
 * disagree on the key. Retention uses it inside every delete batch (`outbox-prune.ts`).
 */
export const MAINTENANCE_LOCK_NAME = 'worksync:maintenance';

/** The run-level lock's name: one retention `apply` run at a time (a session lock, this file). */
export const RETENTION_RUN_LOCK_NAME = 'worksync:retention-run';

/** The lock could not be taken or checked, so its state is unknown (never read as "free"). */
export class MaintenanceLockError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MaintenanceLockError';
  }
}

/** The lock was held and is no longer certain to be: the connection broke or the database says it is gone. */
export class MaintenanceLockLostError extends MaintenanceLockError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MaintenanceLockLostError';
  }
}

/** A lock this process holds. */
export interface MaintenanceLockHandle {
  /** Asks the database, on the lock's own connection, whether the lock is still held. Throws MaintenanceLockLostError if not (or if that cannot be told). */
  assertHeld(): Promise<void>;
  /** Releases the lock and closes its connection. Safe to call twice; never throws. */
  release(): Promise<void>;
}

export type MaintenanceLockResult =
  { acquired: true; lock: MaintenanceLockHandle } | { acquired: false };

export interface MaintenanceLockOptions {
  /** How long to wait for the connection to open. */
  connectTimeoutMs?: number;
  /** How long any one query on the lock's connection may take before the lock counts as lost. */
  queryTimeoutMs?: number;
  /** How long the connection may take to close before the socket is destroyed. */
  closeTimeoutMs?: number;
  /** Shown in pg_stat_activity. Not `pg_dump` or `pg_restore`: those names mean "a backup or restore". */
  applicationName?: string;
  /**
   * Which lock to take: RETENTION_RUN_LOCK_NAME by default. (A test passes MAINTENANCE_LOCK_NAME to stand in
   * for a retention process of step S4, which held the shared key for its whole run.)
   */
  name?: string;
}

// The lock's name is always the one parameter ($1), hashed by the database.
const KEY = 'hashtextextended($1::text, 0)';
const TRY_LOCK_SQL = `SELECT pg_try_advisory_lock(${KEY}) AS "got"`;
const UNLOCK_SQL = `SELECT pg_advisory_unlock(${KEY}) AS "released"`;
// An advisory lock on a bigint key shows in pg_locks as classid (high 32 bits), objid (low 32 bits),
// objsubid 1. This asks whether THIS session holds it, exclusively, now.
const HELD_SQL = `SELECT EXISTS (
  SELECT 1 FROM pg_locks
  WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
    AND mode = 'ExclusiveLock' AND objsubid = 1
    AND ((classid::bigint << 32) | objid::bigint) = ${KEY}) AS "held"`;

/** Makes sure a client is gone, whatever state it is in. Never throws. */
async function close(client: Client, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.end(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    // the connection is broken already; the destroy below is what matters
  } finally {
    if (timer) clearTimeout(timer);
    // A connection that did not close in time (a hung peer): drop the socket. The server then ends the
    // session, which releases the lock.
    (
      client as unknown as { connection?: { stream?: { destroy(): void } } }
    ).connection?.stream?.destroy();
  }
}

/**
 * Tries once, without waiting, to take the run-level lock (`options.name`, RETENTION_RUN_LOCK_NAME by default)
 * on `databaseUrl`'s database.
 *
 *   `{ acquired: true, lock }`   this process holds the lock until `lock.release()` (or the connection dies)
 *   `{ acquired: false }`        somebody else holds it (for the run key: another retention run)
 *   throws MaintenanceLockError  the state could not be determined: treat it as "not safe", never as "free"
 */
export async function tryAcquireMaintenanceLock(
  databaseUrl: string,
  options: MaintenanceLockOptions = {},
): Promise<MaintenanceLockResult> {
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const queryTimeoutMs = options.queryTimeoutMs ?? 10_000;
  const closeTimeoutMs = options.closeTimeoutMs ?? 5_000;
  const name = options.name ?? RETENTION_RUN_LOCK_NAME;
  const client = new Client({
    connectionString: databaseUrl,
    application_name: options.applicationName ?? 'worksync-retention-lock',
    connectionTimeoutMillis: connectTimeoutMs,
    query_timeout: queryTimeoutMs,
    keepAlive: true,
  });

  let lost: MaintenanceLockLostError | undefined;
  let released = false;
  const markLost = (reason: string, cause?: unknown): MaintenanceLockLostError => {
    lost ??= new MaintenanceLockLostError(`the maintenance lock was lost: ${reason}`, { cause });
    return lost;
  };
  // An error on an idle connection is an 'error' EVENT; without a listener it would crash the process.
  client.on('error', (error) => {
    markLost('its connection failed', error);
  });
  client.on('end', () => {
    if (!released) markLost('its connection ended');
  });

  let got: boolean;
  try {
    await client.connect();
    const result = await client.query<{ got: boolean }>(TRY_LOCK_SQL, [name]);
    got = result.rows[0]?.got === true;
  } catch (error) {
    await close(client, closeTimeoutMs);
    throw new MaintenanceLockError(
      'the maintenance lock could not be taken or checked (state unknown)',
      { cause: error },
    );
  }
  if (!got) {
    released = true;
    await close(client, closeTimeoutMs);
    return { acquired: false };
  }

  const lock: MaintenanceLockHandle = {
    async assertHeld() {
      if (released) throw new MaintenanceLockLostError('the maintenance lock was already released');
      if (lost) throw lost;
      let cause: unknown;
      try {
        const result = await client.query<{ held: boolean }>(HELD_SQL, [name]);
        if (result.rows[0]?.held === true) return;
      } catch (error) {
        cause = error;
      }
      // Either the database said "no", or it could not be asked in time: both mean "not certain".
      const reason = markLost(
        cause === undefined
          ? 'the database says this session no longer holds it'
          : 'it could not be confirmed',
        cause,
      );
      released = true; // a lock that cannot be confirmed is dropped, not kept
      await close(client, closeTimeoutMs);
      throw reason;
    },
    async release() {
      if (released) return;
      released = true;
      if (!lost) {
        try {
          await client.query(UNLOCK_SQL, [name]); // explicit, so "released" is true when this function returns
        } catch {
          // ending the connection releases it anyway
        }
      }
      await close(client, closeTimeoutMs);
    },
  };
  return { acquired: true, lock };
}
