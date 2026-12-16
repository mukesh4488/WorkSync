import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { runBackup, type BackupDeps } from '../src/backup';
import { MaintenanceLockError, MaintenanceLockLostError } from '../src/errors';
import type { LockTimings } from '../src/maintenance-lock';
import { silentLogger } from '../src/log';
import { MemoryObjectStore } from '../src/objectStore';
import { PostgresTools } from '../src/postgres';
import { runRestore, type RestoreDeps } from '../src/restore';
import {
  backendPids,
  createDatabase,
  databaseUrl,
  dropDatabase,
  holdLockExternally,
  lockIsFree,
  sleepMs,
  sql,
  terminateSessions,
  until,
} from './helpers';

/**
 * A real backup and a real restore (real pg_dump, pg_restore and psql, a real PostgreSQL, in-memory
 * object stores) running under the maintenance lock (ADR-041, decision 11(a)). What is proved: the lock
 * is held exactly while the database is read or written, a held lock stops the operation before it
 * starts, a lost lock stops pg_dump / pg_restore and fails the operation, and every path gives the lock back.
 */
const SRC = 'worksync_lock_src';
const TGT = 'worksync_lock_tgt';
const APP = 'worksync-backup-lock';
const FAST: Partial<LockTimings> = { pollMs: 100, heartbeatMs: 150, staleMs: 3000, closeMs: 5000 };
const master = randomBytes(32);

/** Counts what reached the database tools. */
class RecordingTools extends PostgresTools {
  calls: string[] = [];
  override dump(signal?: AbortSignal) {
    this.calls.push('dump');
    return super.dump(signal);
  }
  override async serverVersion() {
    this.calls.push('serverVersion');
    return super.serverVersion();
  }
}

/** A destination that runs `onDatabaseChunk` when the database artifact's first bytes arrive, and can stall there. */
class ProbeStore extends MemoryObjectStore {
  onDatabaseChunk?: () => Promise<void> | void;
  override async put(key: string, body: AsyncIterable<Buffer | Uint8Array>, ct?: string) {
    if (!key.endsWith('database.dump.enc') || !this.onDatabaseChunk)
      return super.put(key, body, ct);
    const hook = this.onDatabaseChunk;
    let first = true;
    const wrapped = (async function* () {
      for await (const chunk of body) {
        if (first) {
          first = false;
          await hook();
        }
        yield chunk;
      }
    })();
    return super.put(key, wrapped, ct);
  }
}

function backupDeps(over: Partial<BackupDeps> = {}): BackupDeps & {
  database: RecordingTools;
  destination: ProbeStore;
  sourceFiles: MemoryObjectStore;
} {
  const sourceFiles = new MemoryObjectStore('memory://app-files');
  sourceFiles.objects.set('org/1/a', { data: randomBytes(2000) });
  return {
    database: new RecordingTools(databaseUrl(SRC), undefined, FAST),
    sourceFiles,
    destination: new ProbeStore('memory://offsite'),
    prefix: 'worksync',
    createBucket: false,
    master,
    keyId: 'k1',
    verifyAfter: false,
    lockWaitMs: 20_000,
    log: silentLogger,
    ...over,
  } as ReturnType<typeof backupDeps>;
}

function restoreDeps(source: MemoryObjectStore, over: Partial<RestoreDeps> = {}): RestoreDeps {
  return {
    source,
    prefix: 'worksync',
    master,
    targetDatabase: new PostgresTools(databaseUrl(TGT), undefined, FAST),
    targetFiles: new MemoryObjectStore('memory://restored-files'),
    targetIsLiveDatabase: false,
    targetIsLiveFiles: false,
    lockWaitMs: 20_000,
    log: silentLogger,
    ...over,
  };
}

const options = { backup: 'latest', allowNonEmpty: false, replaceLive: false, dryRun: false };
const tablesIn = (db: string) =>
  Number(sql(db, `SELECT count(*) FROM pg_tables WHERE schemaname = 'public'`));

/** The stored backup the restore tests read, made once from the big source database. */
let stored: MemoryObjectStore;

beforeAll(async () => {
  createDatabase(SRC);
  sql(
    SRC,
    `CREATE TABLE _prisma_migrations (id text PRIMARY KEY, migration_name text NOT NULL, finished_at timestamptz, rolled_back_at timestamptz);
     INSERT INTO _prisma_migrations VALUES ('1', '20260101_init', now(), NULL), ('2', '20260201_more', now(), NULL);
     CREATE TABLE items (id serial PRIMARY KEY, body text NOT NULL);
     INSERT INTO items (body) SELECT repeat(md5(i::text), 3) FROM generate_series(1, 400000) i;`,
  );
  const deps = backupDeps();
  await runBackup(deps);
  stored = deps.destination;
}, 120_000);

afterAll(() => {
  dropDatabase(SRC);
  dropDatabase(TGT);
});

beforeEach(() => createDatabase(TGT));

describe('a real backup under the maintenance lock', () => {
  it('holds the lock while the database is dumped and gives it back before the files are read', async () => {
    const deps = backupDeps();
    const seen: { duringDump?: boolean; duringFiles?: boolean } = {};
    deps.destination.onDatabaseChunk = () => {
      seen.duringDump = lockIsFree(SRC);
    };
    const realList = deps.sourceFiles.list.bind(deps.sourceFiles);
    deps.sourceFiles.list = async function* (prefix: string) {
      seen.duringFiles = lockIsFree(SRC); // is the lock free now, while the files are being read?
      yield* realList(prefix);
    };
    await runBackup(deps);
    expect(seen.duringDump).toBe(false); // somebody (the backup) held it
    expect(seen.duringFiles).toBe(true); // released: the files do not touch the database
    expect(lockIsFree(SRC)).toBe(true);
  });

  it('fails at once, reading and uploading nothing, when a retention run (or anything) holds the lock', async () => {
    const other = await holdLockExternally(SRC);
    try {
      const deps = backupDeps({ lockWaitMs: 300 });
      await expect(runBackup(deps)).rejects.toBeInstanceOf(MaintenanceLockError);
      expect(deps.database.calls).toEqual([]); // not even the server version was read
      expect(deps.destination.objects.size).toBe(0); // no backup, no manifest
      expect(backendPids(SRC, 'pg_dump')).toEqual([]);
    } finally {
      await other.release();
    }
    expect(lockIsFree(SRC)).toBe(true);
  });

  it('waits for a lock that is about to be released and then completes a verified backup', async () => {
    const other = await holdLockExternally(SRC);
    const release = sleepMs(700).then(() => other.release());
    const deps = backupDeps({ lockWaitMs: 15_000, verifyAfter: true });
    const manifest = await runBackup(deps);
    await release;
    expect(manifest.artifacts).toHaveLength(2);
    expect([...deps.destination.objects.keys()].some((k) => k.endsWith('manifest.json'))).toBe(
      true,
    );
    expect(lockIsFree(SRC)).toBe(true);
  });

  it('a backup that fails during the dump gives the lock back', async () => {
    const deps = backupDeps();
    deps.destination.failPuts = true;
    await expect(runBackup(deps)).rejects.toThrow('storage unavailable');
    expect(lockIsFree(SRC)).toBe(true);
    // The upload never read pg_dump's output: pg_dump must not be left blocked on a full pipe, holding a session.
    await until(() => backendPids(SRC, 'pg_dump').length === 0, 8000, 'pg_dump to be gone');
  });

  it('when the lock is lost during the dump, pg_dump is killed, the backup fails and no manifest is written', async () => {
    const deps = backupDeps();
    let gate: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => (gate = resolve));
    deps.destination.onDatabaseChunk = async () => {
      // pg_dump is mid-way (its output is not being read): the lock's session dies now.
      expect(terminateSessions(SRC, APP)).toBe(1);
      await stalled;
    };
    const result = runBackup(deps);
    result.catch(() => undefined);
    try {
      await expect(result).rejects.toBeInstanceOf(MaintenanceLockLostError);
    } finally {
      gate(); // never leave the stalled upload hanging, even when the assertion fails
    }
    await until(() => backendPids(SRC, 'pg_dump').length === 0, 8000, 'pg_dump to be gone');
    expect([...deps.destination.objects.keys()].some((k) => k.endsWith('manifest.json'))).toBe(
      false,
    );
    expect(lockIsFree(SRC)).toBe(true);
  });
});

describe('a real restore under the maintenance lock', () => {
  it('holds the lock on the TARGET while pg_restore writes, and gives it back when done', async () => {
    const source = new ProbeStore('memory://offsite-copy');
    for (const [key, value] of stored.objects) source.objects.set(key, value);
    const duringRestore: { target?: boolean; sourceDb?: boolean } = {};
    const realGet = source.get.bind(source);
    source.get = async (key: string) => {
      const found = await realGet(key);
      if (found && key.endsWith('database.dump.enc')) {
        duringRestore.target = lockIsFree(TGT); // the restore has begun: the target's lock is held
        duringRestore.sourceDb = lockIsFree(SRC); // the source database is not the one being maintained
      }
      return found;
    };
    const report = await runRestore(restoreDeps(source), { ...options, only: 'database' });
    expect(report.databaseRestored).toBe(true);
    expect(duringRestore).toEqual({ target: false, sourceDb: true });
    expect(sql(TGT, 'SELECT count(*) FROM items')).toBe('400000');
    expect(lockIsFree(TGT)).toBe(true);
  });

  it('refuses to start while the target is under another maintenance operation: nothing is restored', async () => {
    const other = await holdLockExternally(TGT);
    try {
      await expect(
        runRestore(restoreDeps(stored, { lockWaitMs: 300 }), { ...options, only: 'database' }),
      ).rejects.toBeInstanceOf(MaintenanceLockError);
      expect(tablesIn(TGT)).toBe(0); // the target is exactly as it was
      expect(backendPids(TGT, 'pg_restore')).toEqual([]);
    } finally {
      await other.release();
    }
    expect(lockIsFree(TGT)).toBe(true);
  });

  it('a restore refused for safety (non-empty target) gives the lock back', async () => {
    sql(TGT, 'CREATE TABLE already_here (id int)');
    await expect(runRestore(restoreDeps(stored), { ...options, only: 'database' })).rejects.toThrow(
      /already holds data/,
    );
    expect(lockIsFree(TGT)).toBe(true);
  });

  it('when the lock is lost mid-restore, pg_restore is killed and the single transaction leaves the target empty', async () => {
    const source = new MemoryObjectStore('memory://stalling');
    for (const [key, value] of stored.objects) source.objects.set(key, value);
    let release: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const realGet = source.get.bind(source);
    source.get = async (key: string) => {
      const found = await realGet(key);
      if (!found || !key.endsWith('database.dump.enc')) return found;
      // The first read of the artifact is the integrity check made before anything is locked: let it pass.
      if (++reads === 1) return found;
      // Hand pg_restore the first part of the dump, then stop: it is mid-way, in its transaction.
      const data = source.objects.get(key)!.data;
      const part = data.subarray(0, Math.floor(data.length / 2));
      return {
        ...found,
        body: Readable.from(
          (async function* () {
            yield part;
            await stalled;
          })(),
        ),
      };
    };
    const result = runRestore(restoreDeps(source), { ...options, only: 'database' });
    result.catch(() => undefined);
    await until(() => backendPids(TGT, 'pg_restore').length > 0, 15_000, 'pg_restore to start');
    expect(terminateSessions(TGT, APP)).toBe(1); // the lock's session dies
    try {
      await expect(result).rejects.toBeInstanceOf(MaintenanceLockLostError); // the lock error, not a vague pipe failure
    } finally {
      release();
    }
    await until(() => backendPids(TGT, 'pg_restore').length === 0, 8000, 'pg_restore to be gone');
    expect(tablesIn(TGT)).toBe(0); // nothing half-restored
    expect(lockIsFree(TGT)).toBe(true);
  });
});
