/**
 * Settings, read from environment variables. A secret can be given directly (`NAME`) or as the path
 * of a file that holds it (`NAME_FILE`, for Docker/Kubernetes secrets); giving both is an error.
 * Messages here name variables, never values.
 *
 *   Source (the running application; the same names the application itself uses)
 *     DATABASE_URL, S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY, S3_FORCE_PATH_STYLE
 *   Offsite destination (required for every backup)
 *     BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY, BACKUP_S3_SECRET_KEY,
 *     BACKUP_S3_REGION (us-east-1), BACKUP_S3_PREFIX (worksync), BACKUP_S3_FORCE_PATH_STYLE (true),
 *     BACKUP_S3_CREATE_BUCKET (false)
 *   Encryption
 *     BACKUP_ENCRYPTION_KEY (base64, 32+ bytes), BACKUP_KEY_ID (label, default "k1")
 *   Restore target (never defaults to the application's own database or bucket)
 *     RESTORE_DATABASE_URL, RESTORE_S3_ENDPOINT, RESTORE_S3_BUCKET, RESTORE_S3_ACCESS_KEY,
 *     RESTORE_S3_SECRET_KEY, RESTORE_S3_REGION, RESTORE_S3_FORCE_PATH_STYLE
 *   Scheduler (daemon command)
 *     BACKUP_SCHEDULE_UTC ("02:30"), BACKUP_RETRY_MINUTES (60), BACKUP_VERIFY_AFTER (true),
 *     BACKUP_STATE_FILE (/tmp/backup-state.json)
 *   Staleness and hangs (daemon, status, health)
 *     BACKUP_MAX_AGE_HOURS (26): the newest complete backup may not be older than this; above 24 h
 *       so a normal day never trips it. `status` and the container health check use the same limit.
 *     BACKUP_UNHEALTHY_AFTER_FAILURES (2): this many failed attempts in a row make the container
 *       unhealthy at once, without waiting for the age limit (a failure that survived a retry).
 *     BACKUP_RUN_TIMEOUT_MINUTES (360): a run that takes longer is assumed hung; the daemon exits
 *       (Docker restarts it and it backs up again) instead of blocking every later backup.
 *   Maintenance lock (backup and restore; ADR-041, decision 11(a))
 *     BACKUP_LOCK_WAIT_SECONDS (300): how long a backup or restore waits for the database's maintenance
 *       lock when another operation (a retention run, a backup, a restore) holds it, before it fails.
 *       0 means try once.
 */
import { readFileSync } from 'node:fs';
import { ConfigError, SafetyError } from './errors';

export type Env = Record<string, string | undefined>;

export interface S3Settings {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

function readSecret(env: Env, name: string): string | undefined {
  const direct = env[name];
  const file = env[`${name}_FILE`];
  if (direct && file) throw new ConfigError(`set either ${name} or ${name}_FILE, not both`);
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim();
    } catch {
      throw new ConfigError(`${name}_FILE points to a file that cannot be read`);
    }
  }
  return direct?.trim() || undefined;
}

function bool(env: Env, name: string, fallback: boolean): boolean {
  const value = env[name]?.trim().toLowerCase();
  if (value === undefined || value === '') return fallback;
  if (['true', '1', 'yes'].includes(value)) return true;
  if (['false', '0', 'no'].includes(value)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

function requireValue(value: string | undefined, name: string): string {
  if (!value) throw new ConfigError(`${name} is not set`);
  if (/change_me/i.test(value)) throw new ConfigError(`${name} is still the example value`);
  return value;
}

function s3Settings(env: Env, prefix: string, defaultPathStyle: boolean): S3Settings {
  const endpoint = requireValue(env[`${prefix}_ENDPOINT`]?.trim(), `${prefix}_ENDPOINT`);
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
  } catch {
    throw new ConfigError(`${prefix}_ENDPOINT must be an http(s) address`);
  }
  return {
    endpoint,
    region: env[`${prefix}_REGION`]?.trim() || 'us-east-1',
    bucket: requireValue(env[`${prefix}_BUCKET`]?.trim(), `${prefix}_BUCKET`),
    accessKeyId: requireValue(readSecret(env, `${prefix}_ACCESS_KEY`), `${prefix}_ACCESS_KEY`),
    secretAccessKey: requireValue(readSecret(env, `${prefix}_SECRET_KEY`), `${prefix}_SECRET_KEY`),
    forcePathStyle: bool(env, `${prefix}_FORCE_PATH_STYLE`, defaultPathStyle),
  };
}

export interface SourceSettings {
  databaseUrl: string;
  files: S3Settings;
}

export function loadSource(env: Env): SourceSettings {
  return {
    databaseUrl: requireValue(readSecret(env, 'DATABASE_URL'), 'DATABASE_URL'),
    files: s3Settings(env, 'S3', true),
  };
}

export interface DestinationSettings {
  s3: S3Settings;
  /** Key prefix inside the destination bucket, without slashes at the ends. */
  prefix: string;
  createBucket: boolean;
}

export function loadDestination(env: Env): DestinationSettings {
  if (!env['BACKUP_S3_ENDPOINT']?.trim()) {
    throw new ConfigError(
      'no offsite backup destination is configured (BACKUP_S3_ENDPOINT is not set): refusing to run, a backup that stays next to the data is not a backup',
    );
  }
  const prefix = (env['BACKUP_S3_PREFIX']?.trim() || 'worksync').replace(/^\/+|\/+$/g, '');
  if (prefix === '' || /[^A-Za-z0-9._\-/]/.test(prefix)) {
    throw new ConfigError(
      'BACKUP_S3_PREFIX may only contain letters, digits, ".", "_", "-" and "/"',
    );
  }
  return {
    s3: s3Settings(env, 'BACKUP_S3', true),
    prefix,
    createBucket: bool(env, 'BACKUP_S3_CREATE_BUCKET', false),
  };
}

export function loadEncryptionKeyText(env: Env): { key: string | undefined; keyId: string } {
  const keyId = env['BACKUP_KEY_ID']?.trim() || 'k1';
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(keyId)) throw new ConfigError('BACKUP_KEY_ID is not valid');
  return { key: readSecret(env, 'BACKUP_ENCRYPTION_KEY'), keyId };
}

export interface RestoreTarget {
  databaseUrl: string;
  files: S3Settings;
}

export function loadRestoreTarget(env: Env): RestoreTarget {
  return {
    databaseUrl: requireValue(readSecret(env, 'RESTORE_DATABASE_URL'), 'RESTORE_DATABASE_URL'),
    files: s3Settings(env, 'RESTORE_S3', true),
  };
}

export interface ScheduleSettings {
  hourUtc: number;
  minuteUtc: number;
  retryMinutes: number;
  verifyAfter: boolean;
  stateFile: string;
  maxAgeHours: number;
  runTimeoutMinutes: number;
  unhealthyAfterFailures: number;
}

export function loadSchedule(env: Env): ScheduleSettings {
  const at = env['BACKUP_SCHEDULE_UTC']?.trim() || '02:30';
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at);
  if (!match) throw new ConfigError('BACKUP_SCHEDULE_UTC must look like 02:30 (24-hour, UTC)');
  const retry = Number(env['BACKUP_RETRY_MINUTES']?.trim() || '60');
  if (!Number.isInteger(retry) || retry < 1 || retry > 720) {
    throw new ConfigError('BACKUP_RETRY_MINUTES must be a whole number from 1 to 720');
  }
  const maxAge = Number(env['BACKUP_MAX_AGE_HOURS']?.trim() || '26');
  if (!Number.isFinite(maxAge) || maxAge <= 24 || maxAge > 168) {
    throw new ConfigError(
      'BACKUP_MAX_AGE_HOURS must be a number above 24 and at most 168 (a daily backup is up to 24 hours old)',
    );
  }
  const timeout = Number(env['BACKUP_RUN_TIMEOUT_MINUTES']?.trim() || '360');
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 1440) {
    throw new ConfigError('BACKUP_RUN_TIMEOUT_MINUTES must be a whole number from 1 to 1440');
  }
  const failuresLimit = Number(env['BACKUP_UNHEALTHY_AFTER_FAILURES']?.trim() || '2');
  if (!Number.isInteger(failuresLimit) || failuresLimit < 1 || failuresLimit > 24) {
    throw new ConfigError('BACKUP_UNHEALTHY_AFTER_FAILURES must be a whole number from 1 to 24');
  }
  return {
    hourUtc: Number(match[1]),
    minuteUtc: Number(match[2]),
    retryMinutes: retry,
    verifyAfter: bool(env, 'BACKUP_VERIFY_AFTER', true),
    stateFile: env['BACKUP_STATE_FILE']?.trim() || '/tmp/backup-state.json',
    maxAgeHours: maxAge,
    runTimeoutMinutes: timeout,
    unhealthyAfterFailures: failuresLimit,
  };
}

/** How long a backup or restore waits for the maintenance lock, in milliseconds (default 5 minutes). */
export function loadLockWaitMs(env: Env): number {
  const seconds = Number(env['BACKUP_LOCK_WAIT_SECONDS']?.trim() || '300');
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) {
    throw new ConfigError('BACKUP_LOCK_WAIT_SECONDS must be a whole number from 0 to 3600');
  }
  return seconds * 1000;
}

function hostKey(endpoint: string): string {
  const url = new URL(endpoint);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return `${url.hostname.toLowerCase()}:${port}`;
}

/**
 * The application's own MinIO must never be the only place a backup goes. The destination is refused
 * when it is the same storage service (same host and port, whatever the bucket) as the application's
 * file storage. Two different names for the same server cannot be detected from here; the setup
 * guide says so.
 */
export function assertOffsiteIsNotProduction(destination: S3Settings, source: S3Settings): void {
  if (hostKey(destination.endpoint) === hostKey(source.endpoint)) {
    throw new SafetyError(
      `the backup destination (${destination.endpoint}) is the same storage service as the application's file storage: it must be a different, offsite service`,
    );
  }
}

/** True when the restore target is the live database or bucket (only checked, to demand a second flag). */
export function sameDatabase(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return (
      left.hostname.toLowerCase() === right.hostname.toLowerCase() &&
      (left.port || '5432') === (right.port || '5432') &&
      left.pathname === right.pathname
    );
  } catch {
    return false;
  }
}

export function sameBucket(a: S3Settings, b: S3Settings): boolean {
  return hostKey(a.endpoint) === hostKey(b.endpoint) && a.bucket === b.bucket;
}
