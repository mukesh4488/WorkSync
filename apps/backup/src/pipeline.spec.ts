import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { runBackup, type BackupDeps } from './backup';
import { listBackups, verifyBackup } from './catalog';
import {
  IntegrityError,
  MaintenanceLockError,
  MaintenanceLockLostError,
  SafetyError,
} from './errors';
import type { AcquireOptions, MaintenanceLock } from './maintenance-lock';
import { silentLogger } from './log';
import { MemoryObjectStore } from './objectStore';
import type { Database } from './postgres';
import { runRestore, selectBackup, type RestoreDeps } from './restore';

const master = randomBytes(32);

class FakeDatabase implements Database {
  readonly description = 'fake:5432/worksync';
  dumpBytes = randomBytes(2_500_000);
  empty = true;
  migrations = ['20260101_init', '20260201_more'];
  restored?: Buffer;
  restoreCalls: boolean[] = [];
  failDumpAfter = -1;
  failRestore = false;
  /** What happened, in order: the maintenance lock and the database work that must happen under it. */
  events: string[] = [];
  /** Set to make the lock unavailable (another operation holds it, or its state is unknown). */
  lockError?: Error;
  /** The abort reason that reached the last dump/restore, if any. */
  lastSignal?: AbortSignal;
  private lockController?: AbortController;

  async acquireMaintenanceLock(options: AcquireOptions): Promise<MaintenanceLock> {
    this.events.push(`lock:acquire(wait=${options.waitMs})`);
    if (this.lockError) throw this.lockError;
    const controller = new AbortController();
    this.lockController = controller;
    let rejectLost: (e: Error) => void = () => undefined;
    const lost = new Promise<never>((_, reject) => (rejectLost = reject));
    lost.catch(() => undefined);
    this.loseLock = () => {
      const error = new MaintenanceLockLostError('the maintenance lock was lost: test');
      controller.abort(error);
      rejectLost(error);
    };
    let released = false;
    return {
      signal: controller.signal,
      lost,
      assertHeld: () => {
        if (controller.signal.aborted) throw controller.signal.reason;
      },
      release: async () => {
        if (released) return;
        released = true;
        this.events.push('lock:release');
      },
    };
  }
  loseLock: () => void = () => undefined;

  dump(signal?: AbortSignal): Readable {
    this.events.push('dump');
    this.lastSignal = signal;
    const data = this.dumpBytes;
    const fail = this.failDumpAfter;
    return Readable.from(
      (async function* () {
        yield data.subarray(0, fail >= 0 ? fail : data.length);
        if (fail >= 0) throw new Error('pg_dump failed (exit 1): connection lost');
      })(),
    );
  }
  async restore(input: Readable, replaceExisting: boolean, signal?: AbortSignal): Promise<void> {
    this.events.push('restore');
    this.lastSignal = signal;
    this.restoreCalls.push(replaceExisting);
    const chunks: Buffer[] = [];
    for await (const chunk of input) chunks.push(Buffer.from(chunk));
    if (this.failRestore) throw new Error('pg_restore failed (exit 1): relation already exists');
    this.restored = Buffer.concat(chunks);
    this.empty = false;
  }
  async isEmpty() {
    this.events.push('isEmpty');
    return this.empty;
  }
  async appliedMigrations() {
    this.events.push('appliedMigrations');
    return this.restored || !this.empty || this.migrations.length ? this.migrations : [];
  }
  async serverVersion() {
    this.events.push('serverVersion');
    return '16.16';
  }
}

function setup() {
  const database = new FakeDatabase();
  const sourceFiles = new MemoryObjectStore('memory://app-files');
  sourceFiles.objects.set('org/1/task/1/a', { data: randomBytes(5000), contentType: 'image/png' });
  sourceFiles.objects.set('org/1/task/1/b', {
    data: randomBytes(70_000),
    contentType: 'application/pdf',
  });
  sourceFiles.objects.set('org/2/task/9/c', { data: Buffer.alloc(0) });
  const destination = new MemoryObjectStore('memory://offsite');
  const deps: BackupDeps = {
    database,
    sourceFiles,
    destination,
    prefix: 'worksync',
    createBucket: false,
    master,
    keyId: 'k1',
    verifyAfter: true,
    lockWaitMs: 300_000,
    log: silentLogger,
    now: () => new Date('2026-12-07T02:30:00Z'),
  };
  const targetDb = new FakeDatabase();
  targetDb.migrations = database.migrations;
  const targetFiles = new MemoryObjectStore('memory://restored-files');
  const restoreDeps: RestoreDeps = {
    source: destination,
    prefix: 'worksync',
    master,
    targetDatabase: targetDb,
    targetFiles,
    targetIsLiveDatabase: false,
    targetIsLiveFiles: false,
    lockWaitMs: 300_000,
    log: silentLogger,
  };
  return { database, sourceFiles, destination, deps, targetDb, targetFiles, restoreDeps };
}

const options = { backup: 'latest', allowNonEmpty: false, replaceLive: false, dryRun: false };

describe('backup', () => {
  it('stores an encrypted database dump, an encrypted file archive and a signed manifest, manifest last', async () => {
    const { deps, destination, database } = setup();
    const manifest = await runBackup(deps);
    const keys = [...destination.objects.keys()];
    expect(keys.sort()).toEqual([
      'worksync/backups/20261207T023000Z/database.dump.enc',
      'worksync/backups/20261207T023000Z/files.tar.enc',
      'worksync/backups/20261207T023000Z/manifest.json',
    ]);
    expect(manifest.database.migrations).toEqual(database.migrations);
    expect(manifest.files).toEqual({
      objectCount: 3,
      totalBytes: 75_000,
      skippedBecauseDeleted: 0,
    });
    // nothing readable is stored: neither the dump bytes nor a recognizable file content
    const stored = destination.objects.get(
      'worksync/backups/20261207T023000Z/database.dump.enc',
    )!.data;
    expect(stored.includes(database.dumpBytes.subarray(1000, 1032))).toBe(false);
    expect(manifest.artifacts.map((a) => a.sha256)).toHaveLength(2);
    expect(JSON.stringify(manifest)).not.toMatch(/org\/1|password|secret/i);
  });

  it('writes no manifest when the destination fails, so the run is not a backup', async () => {
    const { deps, destination } = setup();
    destination.failPuts = true;
    await expect(runBackup(deps)).rejects.toThrow('storage unavailable');
    expect([...destination.objects.keys()]).toEqual([]);
  });

  it('writes no manifest when pg_dump dies half way', async () => {
    const { deps, destination, database } = setup();
    database.failDumpAfter = 1_000_000;
    await expect(runBackup(deps)).rejects.toThrow(/pg_dump failed/);
    expect([...destination.objects.keys()].some((k) => k.endsWith('manifest.json'))).toBe(false);
    const found = await listBackups(destination, 'worksync', master);
    expect(found.every((e) => e.state === 'incomplete')).toBe(true);
  });

  it('refuses a database that has no migrations (not a WorkSync database)', async () => {
    const { deps, database } = setup();
    database.migrations = [];
    await expect(runBackup(deps)).rejects.toThrow(/no applied migrations/);
  });

  it('counts a file deleted between listing and download as skipped, not as an error', async () => {
    const { deps, sourceFiles } = setup();
    const realGet = sourceFiles.get.bind(sourceFiles);
    sourceFiles.get = async (key: string) => (key.endsWith('/b') ? null : realGet(key));
    const manifest = await runBackup(deps);
    expect(manifest.files.skippedBecauseDeleted).toBe(1);
    expect(manifest.files.objectCount).toBe(2);
  });
});

describe('verify and listing', () => {
  it('verifies a good backup, and refuses one with a damaged byte in either file', async () => {
    const { deps, destination } = setup();
    const manifest = await runBackup(deps);
    await expect(
      verifyBackup(destination, 'worksync', manifest, master, silentLogger),
    ).resolves.toBeUndefined();
    for (const name of ['database.dump.enc', 'files.tar.enc']) {
      const key = `worksync/backups/${manifest.backupId}/${name}`;
      const original = destination.objects.get(key)!;
      const bad = Buffer.from(original.data);
      bad[Math.floor(bad.length / 2)] = bad[Math.floor(bad.length / 2)]! ^ 0xff;
      destination.objects.set(key, { data: bad });
      await expect(
        verifyBackup(destination, 'worksync', manifest, master, silentLogger),
      ).rejects.toThrow(IntegrityError);
      destination.objects.set(key, original);
    }
  });

  it('refuses a truncated file and a missing file', async () => {
    const { deps, destination } = setup();
    const manifest = await runBackup(deps);
    const key = `worksync/backups/${manifest.backupId}/database.dump.enc`;
    const original = destination.objects.get(key)!;
    destination.objects.set(key, { data: original.data.subarray(0, original.data.length - 100) });
    await expect(
      verifyBackup(destination, 'worksync', manifest, master, silentLogger),
    ).rejects.toThrow(IntegrityError);
    destination.objects.delete(key);
    await expect(
      verifyBackup(destination, 'worksync', manifest, master, silentLogger),
    ).rejects.toThrow(/missing/);
  });

  it('flags an edited manifest, a manifest from another key, and a half-finished backup', async () => {
    const { deps, destination } = setup();
    const manifest = await runBackup(deps);
    const key = `worksync/backups/${manifest.backupId}/manifest.json`;
    const original = destination.objects.get(key)!;

    const edited = JSON.parse(original.data.toString()) as typeof manifest;
    edited.files.objectCount = 999;
    destination.objects.set(key, { data: Buffer.from(JSON.stringify(edited)) });
    let entry = (await listBackups(destination, 'worksync', master))[0]!;
    expect(entry.state).toBe('invalid');
    expect(entry.problem).toMatch(/failed authentication/);
    expect(() => selectBackup([entry], 'latest')).toThrow(IntegrityError);

    destination.objects.set(key, original);
    entry = (await listBackups(destination, 'worksync', randomBytes(32)))[0]!;
    expect(entry.state).toBe('invalid');
    expect(entry.problem).toMatch(/different encryption key \(key id "k1"\)/);
    expect(() => selectBackup([entry], 'latest')).toThrow(/different encryption key/);

    destination.objects.delete(key);
    entry = (await listBackups(destination, 'worksync', master))[0]!;
    expect(entry.state).toBe('incomplete');
  });
});

describe('restore', () => {
  it('restores database bytes and every file, with content types, into empty targets', async () => {
    const { deps, database, sourceFiles, restoreDeps, targetDb, targetFiles } = setup();
    await runBackup(deps);
    const report = await runRestore(restoreDeps, options);
    expect(targetDb.restored!.equals(database.dumpBytes)).toBe(true);
    expect(targetDb.restoreCalls).toEqual([false]);
    expect(report).toMatchObject({ databaseRestored: true, filesRestored: 3, dryRun: false });
    expect([...targetFiles.objects.keys()].sort()).toEqual([...sourceFiles.objects.keys()].sort());
    for (const [key, value] of sourceFiles.objects) {
      expect(targetFiles.objects.get(key)!.data.equals(value.data)).toBe(true);
      expect(targetFiles.objects.get(key)!.contentType).toBe(value.contentType);
    }
  });

  it('verifies before touching anything: a damaged backup restores nothing', async () => {
    const { deps, destination, restoreDeps, targetDb, targetFiles } = setup();
    const manifest = await runBackup(deps);
    const key = `worksync/backups/${manifest.backupId}/files.tar.enc`;
    const data = Buffer.from(destination.objects.get(key)!.data);
    data[data.length - 3] = data[data.length - 3]! ^ 1;
    destination.objects.set(key, { data });
    await expect(runRestore(restoreDeps, options)).rejects.toThrow(IntegrityError);
    expect(targetDb.restored).toBeUndefined();
    expect(targetFiles.objects.size).toBe(0);
  });

  it('refuses a non-empty database or bucket, and a live target needs a second flag', async () => {
    const { deps, restoreDeps, targetDb, targetFiles } = setup();
    await runBackup(deps);
    targetDb.empty = false;
    await expect(runRestore(restoreDeps, options)).rejects.toThrow(SafetyError);
    await expect(runRestore(restoreDeps, options)).rejects.toThrow(/already holds data/);
    await expect(
      runRestore(
        { ...restoreDeps, targetIsLiveDatabase: true },
        { ...options, allowNonEmpty: true },
      ),
    ).rejects.toThrow(/live application database/);
    expect(targetDb.restored).toBeUndefined();
    await runRestore(
      { ...restoreDeps, targetIsLiveDatabase: true },
      { ...options, allowNonEmpty: true, replaceLive: true, only: 'database' },
    );
    expect(targetDb.restoreCalls).toEqual([true]); // replace mode only when explicitly allowed

    targetDb.empty = true;
    targetFiles.objects.set('already/here', { data: Buffer.from('x') });
    await expect(runRestore(restoreDeps, options)).rejects.toThrow(/bucket .* already holds files/);
    await expect(
      runRestore({ ...restoreDeps, targetIsLiveFiles: true }, { ...options, allowNonEmpty: true }),
    ).rejects.toThrow(/live application bucket/);
  });

  it('a dry run verifies and checks the target but restores nothing', async () => {
    const { deps, restoreDeps, targetDb, targetFiles } = setup();
    await runBackup(deps);
    const report = await runRestore(restoreDeps, { ...options, dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(targetDb.restored).toBeUndefined();
    expect(targetFiles.objects.size).toBe(0);
  });

  it('a failed database restore leaves the files alone and says so; the files part can be repeated alone', async () => {
    const { deps, sourceFiles, restoreDeps, targetDb, targetFiles } = setup();
    await runBackup(deps);
    targetDb.failRestore = true;
    await expect(runRestore(restoreDeps, options)).rejects.toThrow(/pg_restore failed/);
    expect(targetFiles.objects.size).toBe(0);
    targetDb.failRestore = false;
    await runRestore(restoreDeps, options);
    // files failed half way the first time: repeat only the files
    targetFiles.objects.delete('org/2/task/9/c');
    await expect(runRestore(restoreDeps, { ...options, only: 'files' })).rejects.toThrow(
      /already holds files/,
    );
    const report = await runRestore(restoreDeps, {
      ...options,
      only: 'files',
      allowNonEmpty: true,
    });
    expect(report.filesRestored).toBe(3);
    expect([...targetFiles.objects.keys()].sort()).toEqual([...sourceFiles.objects.keys()].sort());
  });

  it('fails when the restored schema differs from the backed-up one', async () => {
    const { deps, restoreDeps, targetDb } = setup();
    await runBackup(deps);
    targetDb.migrations = ['20260101_init'];
    await expect(runRestore(restoreDeps, options)).rejects.toThrow(
      /restored schema has 1 migrations/,
    );
  });

  it('restores a chosen older backup by id, and "latest" picks the newest complete one', async () => {
    const { deps, database, destination, restoreDeps, targetDb } = setup();
    await runBackup(deps);
    database.dumpBytes = randomBytes(1000);
    await runBackup({ ...deps, now: () => new Date('2026-12-08T02:30:00Z') });
    await runRestore(restoreDeps, { ...options, backup: '20261207T023000Z', only: 'database' });
    expect(targetDb.restored!.length).toBe(2_500_000);
    targetDb.empty = true;
    await runRestore(restoreDeps, { ...options, only: 'database' });
    expect(targetDb.restored!.length).toBe(1000);
    expect((await listBackups(destination, 'worksync', master)).map((e) => e.id)).toEqual([
      '20261208T023000Z',
      '20261207T023000Z',
    ]);
  });
});

describe('maintenance lock (ADR-041, decision 11(a)): orchestration with a fake database', () => {
  it('a backup takes the lock BEFORE reading the database, holds it through the dump, and releases it before the files', async () => {
    const { deps, database } = setup();
    await runBackup(deps);
    expect(database.events).toEqual([
      'lock:acquire(wait=300000)',
      'serverVersion',
      'appliedMigrations',
      'dump',
      'lock:release',
    ]);
  });

  it('a backup that cannot get the lock fails loudly, reads nothing and uploads nothing', async () => {
    const { deps, database, destination } = setup();
    database.lockError = new MaintenanceLockError('held by another maintenance operation');
    await expect(runBackup(deps)).rejects.toBeInstanceOf(MaintenanceLockError);
    expect(database.events).toEqual(['lock:acquire(wait=300000)']); // no read, no dump
    expect([...destination.objects.keys()]).toEqual([]); // nothing, so no backup, no manifest
  });

  it('a backup whose lock state is unknown fails the same way (never assumes the lock is free)', async () => {
    const { deps, database, destination } = setup();
    database.lockError = new MaintenanceLockError(
      'the maintenance lock could not be taken (state unknown)',
    );
    await expect(runBackup(deps)).rejects.toThrow(/state unknown/);
    expect(database.events).not.toContain('dump');
    expect(destination.objects.size).toBe(0);
  });

  it('the configured wait is what is asked for', async () => {
    const { deps, database } = setup();
    await runBackup({ ...deps, lockWaitMs: 1234 });
    expect(database.events[0]).toBe('lock:acquire(wait=1234)');
  });

  it('a backup that fails during the dump still releases the lock', async () => {
    const { deps, database } = setup();
    database.failDumpAfter = 1000;
    await expect(runBackup(deps)).rejects.toThrow('pg_dump failed');
    expect(database.events.at(-1)).toBe('lock:release');
    expect(database.events.filter((e) => e === 'lock:release')).toHaveLength(1);
  });

  it('a backup of a database without migrations (refused) releases the lock', async () => {
    const { deps, database } = setup();
    database.migrations = [];
    await expect(runBackup(deps)).rejects.toThrow(/no applied migrations/);
    expect(database.events.at(-1)).toBe('lock:release');
  });

  it('a backup whose lock is lost during the dump is stopped: the dump is told to stop and the backup fails', async () => {
    const { deps, database, destination } = setup();
    database.dump = (signal?: AbortSignal) => {
      database.events.push('dump');
      database.lastSignal = signal;
      // Like the real pg_dump: it is reading, the session dies, the dump is killed and the stream FAILS.
      return Readable.from(
        (async function* () {
          yield Buffer.alloc(1000);
          setImmediate(() => database.loseLock());
          await new Promise((_resolve, reject) =>
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
          );
        })(),
      );
    };
    await expect(runBackup(deps)).rejects.toBeInstanceOf(MaintenanceLockLostError);
    expect(database.lastSignal?.aborted).toBe(true);
    expect(database.lastSignal?.reason).toBeInstanceOf(MaintenanceLockLostError);
    expect(database.events.at(-1)).toBe('lock:release');
    expect([...destination.objects.keys()].some((k) => k.endsWith('manifest.json'))).toBe(false);
  });

  it('a restore takes the lock on the TARGET before checking it, holds it through the restore and the schema check', async () => {
    const { deps, restoreDeps, targetDb } = setup();
    await runBackup(deps);
    targetDb.events.length = 0;
    await runRestore(restoreDeps, { ...options, only: 'database' });
    expect(targetDb.events).toEqual([
      'lock:acquire(wait=300000)',
      'isEmpty',
      'restore',
      'appliedMigrations',
      'lock:release',
    ]);
  });

  it('a restore that cannot get the lock restores nothing and checks nothing', async () => {
    const { deps, restoreDeps, targetDb, targetFiles } = setup();
    await runBackup(deps);
    targetDb.events.length = 0;
    targetDb.lockError = new MaintenanceLockError('held by another maintenance operation');
    await expect(runRestore(restoreDeps, options)).rejects.toBeInstanceOf(MaintenanceLockError);
    expect(targetDb.events).toEqual(['lock:acquire(wait=300000)']);
    expect(targetDb.restored).toBeUndefined();
    expect(targetFiles.objects.size).toBe(0); // not even the files were started
  });

  it('a restore refused for safety (non-empty target) still releases the lock', async () => {
    const { deps, restoreDeps, targetDb } = setup();
    await runBackup(deps);
    targetDb.empty = false;
    await expect(runRestore(restoreDeps, options)).rejects.toBeInstanceOf(SafetyError);
    expect(targetDb.events.at(-1)).toBe('lock:release');
    expect(targetDb.restoreCalls).toEqual([]);
  });

  it('a failed restore releases the lock', async () => {
    const { deps, restoreDeps, targetDb } = setup();
    await runBackup(deps);
    targetDb.failRestore = true;
    await expect(runRestore(restoreDeps, { ...options, only: 'database' })).rejects.toThrow(
      'pg_restore failed',
    );
    expect(targetDb.events.at(-1)).toBe('lock:release');
  });

  it('a restore whose lock is lost mid-restore is stopped: the restore is told to stop and the restore fails', async () => {
    const { deps, restoreDeps, targetDb } = setup();
    await runBackup(deps);
    targetDb.restore = async (_input, _replace, signal) => {
      targetDb.events.push('restore');
      targetDb.lastSignal = signal;
      setImmediate(() => targetDb.loseLock());
      await new Promise((_resolve, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    };
    await expect(runRestore(restoreDeps, { ...options, only: 'database' })).rejects.toBeInstanceOf(
      MaintenanceLockLostError,
    );
    expect(targetDb.lastSignal?.aborted).toBe(true);
    expect(targetDb.events.at(-1)).toBe('lock:release');
  });

  it('a dry run and a files-only restore take no lock (they never write the database)', async () => {
    const { deps, restoreDeps, targetDb } = setup();
    await runBackup(deps);
    targetDb.events.length = 0;
    await runRestore(restoreDeps, { ...options, dryRun: true });
    await runRestore(restoreDeps, { ...options, only: 'files' });
    expect(targetDb.events.filter((e) => e.startsWith('lock:'))).toEqual([]);
  });
});
