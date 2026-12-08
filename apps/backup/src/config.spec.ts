import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertOffsiteIsNotProduction,
  loadDestination,
  loadEncryptionKeyText,
  loadRestoreTarget,
  loadSchedule,
  loadSource,
  sameBucket,
  sameDatabase,
} from './config';
import { ConfigError, SafetyError } from './errors';

const source = {
  DATABASE_URL: 'postgresql://worksync:pw@postgres:5432/worksync?schema=public',
  S3_ENDPOINT: 'http://minio:9000',
  S3_BUCKET: 'worksync-files',
  S3_ACCESS_KEY: 'prod-user',
  S3_SECRET_KEY: 'prod-secret-value',
};
const offsite = {
  BACKUP_S3_ENDPOINT: 'https://s3.offsite.example.com',
  BACKUP_S3_BUCKET: 'worksync-backups',
  BACKUP_S3_ACCESS_KEY: 'backup-user',
  BACKUP_S3_SECRET_KEY: 'backup-secret-value',
};

describe('offsite destination', () => {
  it('is required: no destination means no backup', () => {
    expect(() => loadDestination({})).toThrow(/no offsite backup destination/);
    expect(() => loadDestination({ BACKUP_S3_ENDPOINT: '   ' })).toThrow(ConfigError);
  });
  it('demands every setting and rejects example values', () => {
    expect(() => loadDestination({ BACKUP_S3_ENDPOINT: 'https://x.example' })).toThrow(
      /BACKUP_S3_BUCKET is not set/,
    );
    expect(() => loadDestination({ ...offsite, BACKUP_S3_SECRET_KEY: 'CHANGE_ME' })).toThrow(
      /example value/,
    );
    expect(() => loadDestination({ ...offsite, BACKUP_S3_ENDPOINT: 'ftp://x' })).toThrow(
      /http\(s\)/,
    );
    expect(() => loadDestination({ ...offsite, BACKUP_S3_PREFIX: '../x y' })).toThrow(/PREFIX/);
  });
  it('has safe defaults', () => {
    const d = loadDestination(offsite);
    expect(d).toMatchObject({ prefix: 'worksync', createBucket: false });
    expect(d.s3).toMatchObject({ region: 'us-east-1', forcePathStyle: true });
  });
  it('never puts a secret into an error message', () => {
    for (const env of [
      { ...offsite, BACKUP_S3_ACCESS_KEY: '' },
      { ...offsite, BACKUP_S3_ENDPOINT: 'nonsense' },
    ]) {
      try {
        loadDestination(env);
      } catch (error) {
        expect((error as Error).message).not.toContain('backup-secret-value');
      }
    }
  });
});

describe('the application MinIO is never the backup destination', () => {
  const prod = loadSource(source).files;
  const dest = (endpoint: string, bucket = 'worksync-backups') =>
    loadDestination({ ...offsite, BACKUP_S3_ENDPOINT: endpoint, BACKUP_S3_BUCKET: bucket }).s3;

  it('refuses the same service, whatever the bucket, scheme or default port', () => {
    for (const endpoint of [
      'http://minio:9000',
      'http://minio:9000/',
      'http://MINIO:9000',
      'https://minio:9000',
    ]) {
      expect(() => assertOffsiteIsNotProduction(dest(endpoint), prod)).toThrow(SafetyError);
    }
    expect(() =>
      assertOffsiteIsNotProduction(dest('http://minio:9000', 'worksync-files'), prod),
    ).toThrow(/different, offsite service/);
    const bare = loadSource({ ...source, S3_ENDPOINT: 'https://s3.example.com' }).files;
    expect(() => assertOffsiteIsNotProduction(dest('https://s3.example.com:443'), bare)).toThrow(
      SafetyError,
    );
  });
  it('accepts another service, and another port on the same host counts as another service', () => {
    expect(() =>
      assertOffsiteIsNotProduction(dest('https://s3.offsite.example.com'), prod),
    ).not.toThrow();
    expect(() => assertOffsiteIsNotProduction(dest('http://minio:9100'), prod)).not.toThrow();
  });
});

describe('secrets from files', () => {
  it('reads NAME_FILE, trims it, and refuses both forms at once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bk-'));
    const file = join(dir, 'secret');
    writeFileSync(file, 'file-secret\n');
    const d = loadDestination({
      ...offsite,
      BACKUP_S3_SECRET_KEY: undefined,
      BACKUP_S3_SECRET_KEY_FILE: file,
    });
    expect(d.s3.secretAccessKey).toBe('file-secret');
    expect(() => loadDestination({ ...offsite, BACKUP_S3_SECRET_KEY_FILE: file })).toThrow(
      /not both/,
    );
    expect(() =>
      loadDestination({
        ...offsite,
        BACKUP_S3_SECRET_KEY: undefined,
        BACKUP_S3_SECRET_KEY_FILE: join(dir, 'nope'),
      }),
    ).toThrow(/cannot be read/);
    writeFileSync(file, 'abc');
    expect(loadEncryptionKeyText({ BACKUP_ENCRYPTION_KEY_FILE: file })).toEqual({
      key: 'abc',
      keyId: 'k1',
    });
  });
});

describe('restore target and schedule', () => {
  it('has no default target: it must be named explicitly', () => {
    expect(() => loadRestoreTarget(source)).toThrow(/RESTORE_DATABASE_URL is not set/);
  });
  it('recognises a target that is the live database or bucket', () => {
    expect(sameDatabase('postgresql://u:p@postgres:5432/worksync', source.DATABASE_URL)).toBe(true);
    expect(sameDatabase('postgresql://u:p@postgres/worksync', source.DATABASE_URL)).toBe(true);
    expect(sameDatabase('postgresql://u:p@drill-db:5432/worksync', source.DATABASE_URL)).toBe(
      false,
    );
    expect(sameDatabase('postgresql://u:p@postgres:5432/other', source.DATABASE_URL)).toBe(false);
    const prod = loadSource(source).files;
    expect(sameBucket(prod, prod)).toBe(true);
    expect(sameBucket({ ...prod, bucket: 'x' }, prod)).toBe(false);
  });
  it('validates the schedule', () => {
    expect(loadSchedule({})).toMatchObject({
      hourUtc: 2,
      minuteUtc: 30,
      retryMinutes: 60,
      verifyAfter: true,
    });
    expect(() => loadSchedule({ BACKUP_SCHEDULE_UTC: '25:00' })).toThrow(ConfigError);
    expect(() => loadSchedule({ BACKUP_RETRY_MINUTES: '0' })).toThrow(ConfigError);
    expect(() => loadSchedule({ BACKUP_VERIFY_AFTER: 'maybe' })).toThrow(ConfigError);
    // The staleness limit must exceed a day, or a perfectly healthy daily backup would trip it.
    expect(loadSchedule({})).toMatchObject({
      maxAgeHours: 26,
      runTimeoutMinutes: 360,
      unhealthyAfterFailures: 2,
    });
    for (const bad of ['0', '25', '1.5', 'x']) {
      expect(() => loadSchedule({ BACKUP_UNHEALTHY_AFTER_FAILURES: bad })).toThrow(ConfigError);
    }
    expect(
      loadSchedule({ BACKUP_MAX_AGE_HOURS: '30', BACKUP_RUN_TIMEOUT_MINUTES: '90' }),
    ).toMatchObject({
      maxAgeHours: 30,
      runTimeoutMinutes: 90,
    });
    for (const bad of ['24', '12', 'x', '200']) {
      expect(() => loadSchedule({ BACKUP_MAX_AGE_HOURS: bad })).toThrow(ConfigError);
    }
    for (const bad of ['0', '1.5', '1441', 'x']) {
      expect(() => loadSchedule({ BACKUP_RUN_TIMEOUT_MINUTES: bad })).toThrow(ConfigError);
    }
  });
});
