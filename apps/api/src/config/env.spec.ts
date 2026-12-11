import { validateEnv } from './env';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_ACCESS_SECRET: 'a-very-long-random-secret-with-over-32-chars',
};

describe('storage settings', () => {
  it('are optional: without S3_ENDPOINT the API runs with attachments disabled', () => {
    const env = validateEnv(valid);
    expect(env.S3_ENDPOINT).toBeUndefined();
    expect(env.S3_BUCKET).toBe('worksync-files');
    expect(env.S3_FORCE_PATH_STYLE).toBe(true);
  });

  it('need credentials once an endpoint is given', () => {
    expect(() => validateEnv({ ...valid, S3_ENDPOINT: 'http://localhost:9000' })).toThrow(
      /S3_ACCESS_KEY/,
    );
    const env = validateEnv({
      ...valid,
      S3_ENDPOINT: 'http://localhost:9000',
      S3_ACCESS_KEY: 'key',
      S3_SECRET_KEY: 'secret',
      S3_FORCE_PATH_STYLE: 'false',
    });
    expect(env.S3_FORCE_PATH_STYLE).toBe(false);
  });

  it('reject invalid endpoints and bucket names', () => {
    expect(() => validateEnv({ ...valid, S3_ENDPOINT: 'not a url' })).toThrow(/S3_ENDPOINT/);
    expect(() => validateEnv({ ...valid, S3_BUCKET: 'Bad_Bucket!' })).toThrow(/S3_BUCKET/);
  });
});

describe('environment validation', () => {
  it('accepts a minimal valid config and applies defaults', () => {
    const env = validateEnv(valid);
    expect(env.API_PORT).toBe(4000);
    expect(env.ACCESS_TOKEN_TTL_MINUTES).toBe(15);
    expect(env.NODE_ENV).toBe('development');
  });

  it('refuses to start without a database URL', () => {
    expect(() => validateEnv({ JWT_ACCESS_SECRET: valid.JWT_ACCESS_SECRET })).toThrow(
      /DATABASE_URL/,
    );
  });

  it('refuses a JWT secret shorter than 32 characters', () => {
    expect(() => validateEnv({ ...valid, JWT_ACCESS_SECRET: 'short' })).toThrow(
      /JWT_ACCESS_SECRET/,
    );
  });

  it('requires a real recovery secret in production, and accepts none elsewhere', () => {
    const prod = { ...valid, NODE_ENV: 'production', WEB_ORIGIN: 'https://worksync.example.com' };
    expect(() => validateEnv(prod)).toThrow(/REFRESH_RECOVERY_SECRET/);
    expect(() =>
      validateEnv({
        ...prod,
        REFRESH_RECOVERY_SECRET: 'change-me-generate-a-random-secret-of-32-plus-chars',
      }),
    ).toThrow(/REFRESH_RECOVERY_SECRET/);
    expect(() => validateEnv({ ...valid, REFRESH_RECOVERY_SECRET: 'short' })).toThrow(
      /REFRESH_RECOVERY_SECRET/,
    );
    expect(
      validateEnv({ ...prod, REFRESH_RECOVERY_SECRET: 'x'.repeat(40) }).REFRESH_RECOVERY_SECRET,
    ).toBe('x'.repeat(40));
    expect(validateEnv(valid).REFRESH_RECOVERY_SECRET).toBeUndefined();
  });

  it('refuses the example secret in production', () => {
    expect(() =>
      validateEnv({
        ...valid,
        NODE_ENV: 'production',
        JWT_ACCESS_SECRET: 'change-me-generate-a-random-secret-of-32-plus-chars',
      }),
    ).toThrow(/example value/);
  });
  it('requires an https WEB_ORIGIN and secure cookies in production, and allows http elsewhere', () => {
    const prod = {
      ...valid,
      NODE_ENV: 'production',
      REFRESH_RECOVERY_SECRET: 'x'.repeat(40),
      WEB_ORIGIN: 'https://worksync.example.com',
    };
    expect(validateEnv(prod).WEB_ORIGIN).toBe('https://worksync.example.com');
    expect(() => validateEnv({ ...prod, WEB_ORIGIN: 'http://worksync.example.com' })).toThrow(
      /WEB_ORIGIN must be the public https/,
    );
    expect(() => validateEnv({ ...prod, WEB_ORIGIN: undefined })).toThrow(/WEB_ORIGIN/);
    expect(() => validateEnv({ ...prod, COOKIE_SECURE: 'false' })).toThrow(/COOKIE_SECURE/);
    expect(validateEnv({ ...prod, COOKIE_SECURE: 'true' }).COOKIE_SECURE).toBe('true');
    // development and tests keep working over plain http
    expect(validateEnv({ ...valid, WEB_ORIGIN: 'http://localhost:5173' }).WEB_ORIGIN).toBe(
      'http://localhost:5173',
    );
    expect(validateEnv({ ...valid, COOKIE_SECURE: 'false' }).COOKIE_SECURE).toBe('false');
  });
});

describe('TRUST_PROXY', () => {
  it('is off unless set', () => {
    expect(validateEnv(valid).TRUST_PROXY).toBe(false);
    expect(validateEnv({ ...valid, TRUST_PROXY: '' }).TRUST_PROXY).toBe(false);
    expect(validateEnv({ ...valid, TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
    expect(validateEnv({ ...valid, TRUST_PROXY: '0' }).TRUST_PROXY).toBe(false);
  });

  it('accepts a number of proxies, named ranges and address lists', () => {
    expect(validateEnv({ ...valid, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
    expect(validateEnv({ ...valid, TRUST_PROXY: '2' }).TRUST_PROXY).toBe(2);
    expect(validateEnv({ ...valid, TRUST_PROXY: 'loopback' }).TRUST_PROXY).toBe('loopback');
    expect(validateEnv({ ...valid, TRUST_PROXY: '10.0.0.0/8, 172.16.0.5' }).TRUST_PROXY).toBe(
      '10.0.0.0/8,172.16.0.5',
    );
    expect(validateEnv({ ...valid, TRUST_PROXY: 'fd00::/8' }).TRUST_PROXY).toBe('fd00::/8');
  });

  it('refuses "true" and anything that is not an address, because it would trust forged headers', () => {
    for (const bad of ['true', 'yes', 'all', '*', 'proxy.example.com', '1;2']) {
      expect(() => validateEnv({ ...valid, TRUST_PROXY: bad })).toThrow(/TRUST_PROXY/);
    }
  });
});

describe('retention settings (ADR-041)', () => {
  it('default to the approved values: 30 days, 30 days, 1,000 per batch, 10,000 per run', () => {
    const env = validateEnv(valid);
    expect(env.RETENTION_OUTBOX_COMPLETED_DAYS).toBe(30);
    expect(env.RETENTION_REFRESH_GRACE_DAYS).toBe(30);
    expect(env.RETENTION_BATCH_SIZE).toBe(1000);
    expect(env.RETENTION_MAX_ROWS_PER_RUN).toBe(10000);
  });

  it('can be lengthened, but a period shorter than a week is refused', () => {
    expect(
      validateEnv({ ...valid, RETENTION_OUTBOX_COMPLETED_DAYS: '90' })
        .RETENTION_OUTBOX_COMPLETED_DAYS,
    ).toBe(90);
    expect(() => validateEnv({ ...valid, RETENTION_OUTBOX_COMPLETED_DAYS: '6' })).toThrow(
      /RETENTION_OUTBOX_COMPLETED_DAYS/,
    );
    expect(() => validateEnv({ ...valid, RETENTION_REFRESH_GRACE_DAYS: '0' })).toThrow(
      /RETENTION_REFRESH_GRACE_DAYS/,
    );
  });

  it('keep the batch and the run cap inside their bounds, the cap never below one batch', () => {
    expect(() => validateEnv({ ...valid, RETENTION_BATCH_SIZE: '0' })).toThrow(
      /RETENTION_BATCH_SIZE/,
    );
    expect(() => validateEnv({ ...valid, RETENTION_BATCH_SIZE: '5001' })).toThrow(
      /RETENTION_BATCH_SIZE/,
    );
    expect(() => validateEnv({ ...valid, RETENTION_MAX_ROWS_PER_RUN: '100001' })).toThrow(
      /RETENTION_MAX_ROWS_PER_RUN/,
    );
    expect(() =>
      validateEnv({ ...valid, RETENTION_BATCH_SIZE: '2000', RETENTION_MAX_ROWS_PER_RUN: '1999' }),
    ).toThrow(/at least RETENTION_BATCH_SIZE/);
  });

  it('keep deletion OFF by default: only the exact word true switches it on', () => {
    expect(validateEnv(valid).RETENTION_DELETE_ENABLED).toBe('false');
    expect(
      validateEnv({ ...valid, RETENTION_DELETE_ENABLED: 'false' }).RETENTION_DELETE_ENABLED,
    ).toBe('false');
    expect(
      validateEnv({ ...valid, RETENTION_DELETE_ENABLED: 'true' }).RETENTION_DELETE_ENABLED,
    ).toBe('true');
  });

  it('refuse any other spelling of the deletion switch at start-up (no guessing, no typo turns it on)', () => {
    for (const bad of ['yes', '1', 'on', 'TRUE', 'True', ' true', 'enabled', '']) {
      expect(() => validateEnv({ ...valid, RETENTION_DELETE_ENABLED: bad })).toThrow(
        /RETENTION_DELETE_ENABLED/,
      );
    }
  });
});
