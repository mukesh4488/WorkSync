/** Turns environment variables into the objects the commands use. All guards that depend on settings live here. */
import {
  assertOffsiteIsNotProduction,
  loadDestination,
  loadEncryptionKeyText,
  loadLockWaitMs,
  loadRestoreTarget,
  loadSource,
  sameBucket,
  sameDatabase,
  type Env,
  type SourceSettings,
} from './config';
import { parseMasterKey } from './crypto';
import type { BackupDeps } from './backup';
import type { Logger } from './log';
import { createS3Client, S3ObjectStore, type ObjectStore } from './objectStore';
import { PostgresTools } from './postgres';
import type { RestoreDeps } from './restore';

function destinationContext(env: Env) {
  const destination = loadDestination(env);
  const { key, keyId } = loadEncryptionKeyText(env);
  const master = parseMasterKey(key);
  const store = new S3ObjectStore(
    createS3Client(destination.s3),
    destination.s3.bucket,
    destination.s3.endpoint,
  );
  return { destination, master, keyId, store };
}

/** What `list`, `verify`, `status` and `retention-plan` need: the destination and the key only. */
export function buildCatalogContext(env: Env): {
  store: ObjectStore;
  prefix: string;
  master: Buffer;
  keyId: string;
} {
  const { destination, master, keyId, store } = destinationContext(env);
  return { store, prefix: destination.prefix, master, keyId };
}

export function buildBackupDeps(env: Env, log: Logger, verifyAfter: boolean): BackupDeps {
  // The destination is checked first: "no offsite destination" is the most important refusal.
  const { destination, master, keyId, store } = destinationContext(env);
  const source = loadSource(env);
  // The application's own storage must never be the (only) backup destination.
  assertOffsiteIsNotProduction(destination.s3, source.files);
  return {
    database: new PostgresTools(source.databaseUrl),
    sourceFiles: new S3ObjectStore(
      createS3Client(source.files),
      source.files.bucket,
      source.files.endpoint,
    ),
    destination: store,
    prefix: destination.prefix,
    createBucket: destination.createBucket,
    master,
    keyId,
    verifyAfter,
    lockWaitMs: loadLockWaitMs(env),
    log,
  };
}

function optionalSource(env: Env): SourceSettings | null {
  try {
    return loadSource(env);
  } catch {
    return null;
  }
}

export function buildRestoreDeps(env: Env, log: Logger): RestoreDeps {
  const { destination, master, store } = destinationContext(env);
  const target = loadRestoreTarget(env);
  const live = optionalSource(env);
  return {
    source: store,
    prefix: destination.prefix,
    master,
    targetDatabase: new PostgresTools(target.databaseUrl),
    targetFiles: new S3ObjectStore(
      createS3Client(target.files),
      target.files.bucket,
      target.files.endpoint,
    ),
    targetIsLiveDatabase: live !== null && sameDatabase(target.databaseUrl, live.databaseUrl),
    targetIsLiveFiles: live !== null && sameBucket(target.files, live.files),
    lockWaitMs: loadLockWaitMs(env),
    log,
  };
}
