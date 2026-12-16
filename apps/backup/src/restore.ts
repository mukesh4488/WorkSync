/**
 * Restoring a backup: prove it is intact FIRST, check the target is safe to write to, restore the
 * database in a single transaction (all or nothing), then the files (adding objects, deleting none),
 * then check that the restored schema is the one that was backed up.
 */
import { pipeline } from 'node:stream';
import { listBackups, verifyBackup, type CatalogEntry } from './catalog';
import { DecryptStream } from './crypto';
import { IntegrityError, SafetyError } from './errors';
import type { Logger } from './log';
import { holdingMaintenanceLock } from './maintenance-lock';
import {
  artifactContext,
  backupFolder,
  DATABASE_ARTIFACT,
  FILES_ARTIFACT,
  type SignedManifest,
} from './manifest';
import type { ObjectStore } from './objectStore';
import type { Database } from './postgres';
import { readTar } from './tar';

export interface RestoreDeps {
  /** Where the backups are (the offsite destination). */
  source: ObjectStore;
  prefix: string;
  master: Buffer;
  targetDatabase: Database;
  targetFiles: ObjectStore;
  /** True when the target is the application's live database / bucket (it then needs an extra flag). */
  targetIsLiveDatabase: boolean;
  targetIsLiveFiles: boolean;
  /** How long to wait for the target database's maintenance lock when another operation holds it (ADR-041, decision 11(a)). */
  lockWaitMs: number;
  log: Logger;
}

export interface RestoreOptions {
  /** A backup id, or "latest". */
  backup: string;
  only?: 'database' | 'files';
  /** Allow a target that already holds data (the database objects are replaced, in one transaction). */
  allowNonEmpty: boolean;
  /** Needed in addition when the target is the live application's database or bucket. */
  replaceLive: boolean;
  /** Verify and check the target, then stop. */
  dryRun: boolean;
}

export interface RestoreReport {
  backupId: string;
  dryRun: boolean;
  databaseRestored: boolean;
  filesRestored: number | null;
  verifyMs: number;
  databaseMs: number;
  filesMs: number;
  totalMs: number;
}

export function selectBackup(
  entries: CatalogEntry[],
  wanted: string,
): CatalogEntry & { manifest: SignedManifest } {
  const chosen =
    wanted === 'latest'
      ? entries.find((e) => e.state === 'complete')
      : entries.find((e) => e.id === wanted);
  if (!chosen) {
    const unusable = entries.find((e) => e.state !== 'complete');
    throw new IntegrityError(
      wanted === 'latest'
        ? `there is no complete backup${unusable ? ` (newest unusable one: ${unusable.id}: ${unusable.problem ?? unusable.state})` : ''}`
        : `there is no backup "${wanted}"`,
    );
  }
  if (chosen.state !== 'complete' || !chosen.manifest) {
    throw new IntegrityError(
      `backup ${chosen.id} cannot be used: ${chosen.problem ?? chosen.state}`,
    );
  }
  return chosen as CatalogEntry & { manifest: SignedManifest };
}

export async function runRestore(
  deps: RestoreDeps,
  options: RestoreOptions,
): Promise<RestoreReport> {
  const { log } = deps;
  const t0 = Date.now();
  const entries = await listBackups(deps.source, deps.prefix, deps.master);
  const chosen = selectBackup(entries, options.backup);
  const manifest = chosen.manifest;
  const wantDatabase = options.only !== 'files';
  const wantFiles = options.only !== 'database';
  log.info('restore started', {
    backupId: manifest.backupId,
    only: options.only ?? 'all',
    dryRun: options.dryRun,
  });

  // 1. Integrity before anything is touched.
  await verifyBackup(deps.source, deps.prefix, manifest, deps.master, log);
  const verifyMs = Date.now() - t0;

  // 2. Safety checks on the target (a function, so that a real restore runs them UNDER the maintenance
  //    lock: nothing can fill the target between the check and the restore).
  async function checkTarget(): Promise<void> {
    if (wantDatabase) {
      const empty = await deps.targetDatabase.isEmpty();
      if (!empty && !options.allowNonEmpty) {
        throw new SafetyError(
          `the target database (${deps.targetDatabase.description}) already holds data: restore into an empty database, or pass --allow-non-empty to replace it`,
        );
      }
      if (!empty && deps.targetIsLiveDatabase && !options.replaceLive) {
        throw new SafetyError(
          'the target is the live application database and it holds data: stop the application first and pass --replace-live-data as well',
        );
      }
    }
    if (wantFiles) {
      await deps.targetFiles.ensureBucket(true);
      let hasObjects = false;
      for await (const object of deps.targetFiles.list('')) {
        void object;
        hasObjects = true;
        break;
      }
      if (hasObjects && !options.allowNonEmpty) {
        throw new SafetyError(
          `the target bucket (${deps.targetFiles.description}) already holds files: restore into an empty bucket, or pass --allow-non-empty (files are added or overwritten, none are deleted)`,
        );
      }
      if (hasObjects && deps.targetIsLiveFiles && !options.replaceLive) {
        throw new SafetyError(
          'the target is the live application bucket and it holds files: stop the application first and pass --replace-live-data as well',
        );
      }
    }
  }
  if (options.dryRun) {
    await checkTarget();
    log.info('dry run: backup verified and target accepted, nothing was restored', {
      backupId: manifest.backupId,
    });
    return {
      backupId: manifest.backupId,
      dryRun: true,
      databaseRestored: false,
      filesRestored: null,
      verifyMs,
      databaseMs: 0,
      filesMs: 0,
      totalMs: Date.now() - t0,
    };
  }

  const folder = backupFolder(deps.prefix, manifest.backupId);
  async function decrypted(name: string) {
    const object = await deps.source.get(`${folder}${name}`);
    if (!object) throw new IntegrityError(`${name} is missing from the backup`);
    const decrypt = new DecryptStream(deps.master, artifactContext(manifest.backupId, name));
    pipeline(object.body, decrypt, () => undefined); // errors surface on `decrypt`
    return decrypt;
  }

  // 3. The database: one transaction, so a failure leaves the target as it was.
  //
  //    The maintenance lock (ADR-041, decision 11(a)) is taken on the TARGET database before anything is
  //    checked or written, waited for (up to a bound) if a retention run, a backup or another restore
  //    holds it, and held until the restore and the schema check are done. If it is lost meanwhile,
  //    pg_restore is killed (the single transaction rolls back) and the restore fails. A dry run reads
  //    only and takes no lock; neither does a files-only restore (it never touches the database).
  const lock = wantDatabase
    ? await deps.targetDatabase.acquireMaintenanceLock({ waitMs: deps.lockWaitMs, log })
    : null;
  let databaseMs = 0;
  const databasePhase = async (signal?: AbortSignal): Promise<void> => {
    await checkTarget();
    if (!wantDatabase) return;
    const t = Date.now();
    try {
      await deps.targetDatabase.restore(
        await decrypted(DATABASE_ARTIFACT),
        options.allowNonEmpty,
        signal,
      );
    } catch (error) {
      log.error(
        'database restore failed; the target database was not changed (single transaction)',
        {
          backupId: manifest.backupId,
        },
      );
      throw error;
    }
    const applied = await deps.targetDatabase.appliedMigrations();
    if (JSON.stringify(applied) !== JSON.stringify(manifest.database.migrations)) {
      throw new IntegrityError(
        `the restored schema has ${applied.length} migrations, the backup recorded ${manifest.database.migrations.length}`,
      );
    }
    databaseMs = Date.now() - t;
    log.info('database restored', {
      backupId: manifest.backupId,
      migrations: applied.length,
      ms: databaseMs,
    });
  };
  if (lock) await holdingMaintenanceLock(lock, databasePhase);
  else await databasePhase();

  // 4. The files: safe to repeat (same keys, same bytes).
  let filesMs = 0;
  let restored: number | null = null;
  if (wantFiles) {
    const t = Date.now();
    try {
      const totals = await readTar(await decrypted(FILES_ARTIFACT), async (file) => {
        await deps.targetFiles.put(file.key, file.body, file.contentType);
      });
      if (
        totals.files !== manifest.files.objectCount ||
        totals.bytes !== manifest.files.totalBytes
      ) {
        throw new IntegrityError(
          `restored ${totals.files} files / ${totals.bytes} bytes, the backup recorded ${manifest.files.objectCount} / ${manifest.files.totalBytes}`,
        );
      }
      restored = totals.files;
    } catch (error) {
      log.error(
        wantDatabase
          ? 'file restore failed AFTER the database was restored; repeat with: restore <id> --only files --allow-non-empty (safe to repeat)'
          : 'file restore failed; repeat the command (safe to repeat)',
        { backupId: manifest.backupId },
      );
      throw error;
    }
    filesMs = Date.now() - t;
    log.info('files restored', { backupId: manifest.backupId, objects: restored, ms: filesMs });
  }

  const report: RestoreReport = {
    backupId: manifest.backupId,
    dryRun: false,
    databaseRestored: wantDatabase,
    filesRestored: restored,
    verifyMs,
    databaseMs,
    filesMs,
    totalMs: Date.now() - t0,
  };
  log.info('restore complete', { ...report });
  return report;
}
