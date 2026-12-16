/**
 * One backup run: dump PostgreSQL, archive the application's stored files, encrypt and checksum
 * both while streaming, upload them offsite, prove them by reading them back, and only then write
 * the manifest. Nothing is written to the local disk.
 */
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { verifyArtifact } from './catalog';
import { DigestTap, ENCRYPTION_NAME, EncryptStream, keyFingerprint } from './crypto';
import type { Logger } from './log';
import {
  artifactContext,
  backupFolder,
  backupIdFrom,
  DATABASE_ARTIFACT,
  FILES_ARTIFACT,
  MANIFEST_FORMAT,
  MANIFEST_NAME,
  signManifest,
  type ArtifactInfo,
  type SignedManifest,
} from './manifest';
import { holdingMaintenanceLock } from './maintenance-lock';
import type { ObjectStore } from './objectStore';
import type { Database } from './postgres';
import { tarStream, type TarEntry } from './tar';

export interface BackupDeps {
  database: Database;
  /** The application's file storage (read only). */
  sourceFiles: ObjectStore;
  /** The offsite destination. */
  destination: ObjectStore;
  prefix: string;
  createBucket: boolean;
  master: Buffer;
  keyId: string;
  verifyAfter: boolean;
  /** How long to wait for the database's maintenance lock when another operation holds it (ADR-041, decision 11(a)). */
  lockWaitMs: number;
  log: Logger;
  now?: () => Date;
}

export const TOOL_NAME = 'worksync-backup/1';

export async function runBackup(deps: BackupDeps): Promise<SignedManifest> {
  const { database, sourceFiles, destination, prefix, master, log } = deps;
  const clock = deps.now ?? (() => new Date());
  const started = clock();
  const backupId = backupIdFrom(started);
  const folder = backupFolder(prefix, backupId);
  log.info('backup started', {
    backupId,
    database: database.description,
    destination: destination.description,
  });

  await destination.ensureBucket(deps.createBucket);
  await sourceFiles.ensureBucket(false);

  async function store(
    name: string,
    role: ArtifactInfo['role'],
    plain: AsyncIterable<Buffer | Uint8Array>,
  ): Promise<ArtifactInfo> {
    const timer = Date.now();
    const plainTap = new DigestTap();
    const cipherTap = new DigestTap();
    const encrypt = new EncryptStream(master, artifactContext(backupId, name));
    const written = destination.put(`${folder}${name}`, cipherTap);
    await Promise.all([pipeline(plain as Readable, plainTap, encrypt, cipherTap), written]);
    const stored = await destination.head(`${folder}${name}`);
    if (!stored || stored.size !== cipherTap.bytes) {
      throw new Error(
        `${name}: the destination holds ${stored?.size ?? 0} bytes, expected ${cipherTap.bytes}`,
      );
    }
    log.info('uploaded', {
      backupId,
      file: name,
      encryptedBytes: cipherTap.bytes,
      ms: Date.now() - timer,
    });
    return {
      name,
      role,
      bytes: cipherTap.bytes,
      sha256: cipherTap.digest(),
      plaintextBytes: plainTap.bytes,
      plaintextSha256: plainTap.digest(),
      encryption: ENCRYPTION_NAME,
    };
  }

  // 1. The database first, then the files: an attachment row can then never point at a file that
  //    was uploaded after the files were archived (see docs/SETUP_GUIDE.md, "What a backup contains").
  //
  //    The maintenance lock (ADR-041, decision 11(a)) is held for the whole database phase: reading the
  //    schema state and dumping. It is waited for, up to a bound, if a retention run (or a restore) holds
  //    it, and then the backup FAILS (nothing is uploaded under a manifest). It is released as soon as
  //    the database has been read: the files, the read-back and the manifest do not touch the database.
  //    If the lock is lost during the dump, pg_dump is killed and the backup fails.
  const lock = await database.acquireMaintenanceLock({ waitMs: deps.lockWaitMs, log });
  const { serverVersion, migrations, databaseArtifact } = await holdingMaintenanceLock(
    lock,
    async (signal) => {
      // Read the schema state first: it is what a restore is checked against.
      const serverVersion = await database.serverVersion();
      const migrations = await database.appliedMigrations();
      if (migrations.length === 0) {
        throw new Error('the database has no applied migrations: this is not a WorkSync database');
      }
      const databaseArtifact = await store(DATABASE_ARTIFACT, 'database', database.dump(signal));
      return { serverVersion, migrations, databaseArtifact };
    },
  );

  let objectCount = 0;
  let totalBytes = 0;
  let skipped = 0;
  async function* entries(): AsyncGenerator<TarEntry> {
    for await (const object of sourceFiles.list('')) {
      const found = await sourceFiles.get(object.key);
      if (!found) {
        skipped += 1; // deleted by the application since the listing: nothing to back up
        continue;
      }
      objectCount += 1;
      totalBytes += found.size;
      yield {
        key: object.key,
        size: found.size,
        ...(found.contentType ? { contentType: found.contentType } : {}),
        body: found.body,
      };
    }
  }
  const filesArtifact = await store(
    FILES_ARTIFACT,
    'files',
    tarStream(entries(), Math.floor(started.getTime() / 1000)),
  );

  const artifacts = [databaseArtifact, filesArtifact];

  // 2. Prove what was stored by reading it back, before declaring the backup complete.
  if (deps.verifyAfter) {
    for (const artifact of artifacts) {
      await verifyArtifact(destination, prefix, backupId, artifact, master);
    }
    log.info('read back and verified', { backupId, files: artifacts.length });
  } else {
    log.warn('read-back verification is switched off (BACKUP_VERIFY_AFTER=false)', { backupId });
  }

  // 3. The manifest is the commit point.
  const manifest = signManifest(master, {
    format: MANIFEST_FORMAT,
    backupId,
    createdAt: started.toISOString(),
    completedAt: clock().toISOString(),
    tool: TOOL_NAME,
    keyId: deps.keyId,
    keyFingerprint: keyFingerprint(master),
    database: { name: database.description.split('/').pop() ?? '', serverVersion, migrations },
    files: { objectCount, totalBytes, skippedBecauseDeleted: skipped },
    artifacts,
  });
  await destination.put(
    `${folder}${MANIFEST_NAME}`,
    Readable.from([Buffer.from(JSON.stringify(manifest, null, 2) + '\n')]),
    'application/json',
  );
  log.info('backup complete', {
    backupId,
    objects: objectCount,
    encryptedBytes: artifacts.reduce((sum, a) => sum + a.bytes, 0),
    migrations: migrations.length,
    seconds: Math.round((clock().getTime() - started.getTime()) / 1000),
  });
  return manifest;
}
