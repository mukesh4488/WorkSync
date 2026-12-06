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
    const prod = { ...valid, NODE_ENV: 'production' };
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
});
