import { z } from 'zod';

/**
 * How many reverse proxies stand in front of the API (Express "trust proxy"). With the setting
 * off, the API treats the connection's own address as the client, so behind a proxy every person
 * would share the proxy's address (one rate limit for everybody, wrong audit addresses). Accepts a
 * number of hops ("1" = one proxy), "loopback" / "linklocal" / "uniquelocal", or a comma-separated
 * list of IP addresses and CIDR ranges. "true" is refused on purpose: it would trust any
 * X-Forwarded-For header, so anyone could pick the address that is rate limited and audited.
 */
const PROXY_NAMES = new Set(['loopback', 'linklocal', 'uniquelocal']);
export function parseTrustProxy(raw: string | undefined): false | number | string {
  const value = (raw ?? '').trim();
  if (value === '' || value === 'false') return false;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    return hops === 0 ? false : hops;
  }
  const entries = value.split(',').map((e) => e.trim());
  const ok = entries.every((e) => PROXY_NAMES.has(e) || /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(e));
  if (!ok) {
    throw new Error(
      'TRUST_PROXY must be a number of proxies, loopback/linklocal/uniquelocal, or a list of IP addresses or CIDR ranges ("true" is not accepted)',
    );
  }
  return entries.join(',');
}

/**
 * Every environment variable the API needs, validated at startup.
 * If something is missing or unsafe the app refuses to start with a clear message
 * (better than failing mysteriously later).
 */
export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_PORT: z.coerce.number().int().positive().default(4000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    WEB_ORIGIN: z.url().default('http://localhost:5173'),
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().positive().default(15),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(14),
    /**
     * Secret that derives the next refresh token when the browser sends a recovery key (ADR-035,
     * point 9). Required in production. Without it, recovery is switched off and every replay of a
     * used refresh token is treated as theft, exactly as before.
     */
    REFRESH_RECOVERY_SECRET: z
      .string()
      .min(32, 'REFRESH_RECOVERY_SECRET must be at least 32 characters')
      .optional(),
    COOKIE_SECURE: z.enum(['true', 'false']).optional(),
    // Data retention (ADR-041). The periods may be lengthened, not made shorter than a week.
    /** COMPLETED outbox rows older than this many days may be pruned (never any other status). */
    RETENTION_OUTBOX_COMPLETED_DAYS: z.coerce.number().int().min(7).max(3650).default(30),
    /** A refresh-token family may be pruned once every token in it has been expired this many days. */
    RETENTION_REFRESH_GRACE_DAYS: z.coerce.number().int().min(7).max(3650).default(30),
    /** Most rows removed by one statement. */
    RETENTION_BATCH_SIZE: z.coerce.number().int().min(1).max(5000).default(1000),
    /** Most rows removed by one run, over all tables. */
    RETENTION_MAX_ROWS_PER_RUN: z.coerce.number().int().min(1).max(100000).default(10000),
    /**
     * Deletion switch (ADR-041). OFF unless this is exactly `true`: any other word is refused at start-up,
     * so a typo can never turn deletion on (or silently leave a wanted setting off).
     */
    RETENTION_DELETE_ENABLED: z.enum(['true', 'false']).default('false'),
    /** Port of the background worker's health endpoint (GET /health). 0 switches it off. */
    WORKER_HEALTH_PORT: z.coerce.number().int().min(0).max(65535).default(4002),
    /** Address it listens on. Inside a container the health check runs there, so loopback is enough. */
    WORKER_HEALTH_ADDRESS: z.string().min(1).default('127.0.0.1'),
    /** Number of reverse proxies in front of the API; see parseTrustProxy. Off by default. */
    TRUST_PROXY: z
      .string()
      .optional()
      .transform((raw, ctx) => {
        try {
          return parseTrustProxy(raw);
        } catch (error) {
          ctx.addIssue({ code: 'custom', message: (error as Error).message });
          return z.NEVER;
        }
      }),

    // Object storage (S3-compatible: MinIO locally, any S3 in production). All optional: without
    // S3_ENDPOINT the API still runs, and file uploads answer "storage is not configured".
    S3_ENDPOINT: z.url().optional(),
    S3_REGION: z.string().default('us-east-1'),
    S3_ACCESS_KEY: z.string().min(1).optional(),
    S3_SECRET_KEY: z.string().min(1).optional(),
    S3_BUCKET: z
      .string()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'S3_BUCKET must be a valid bucket name')
      .default('worksync-files'),
    S3_FORCE_PATH_STYLE: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),

    // Redis: used by the background worker's queue (BullMQ). The API itself only writes to the
    // database (the outbox), so it runs without Redis; the worker refuses to start without it.
    REDIS_URL: z.string().min(1).optional(),
    QUEUE_PREFIX: z
      .string()
      .regex(/^[A-Za-z0-9:_-]{1,40}$/)
      .default('worksync'),

    // GitHub integration (ADR-030). All optional: when none is set the GitHub screens say
    // "not configured". When any is set, the whole group is required.
    GITHUB_CLIENT_ID: z.string().min(1).optional(),
    GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
    /** 32 random bytes, base64. Encrypts stored GitHub tokens and webhook secrets (AES-256-GCM). */
    GITHUB_TOKEN_ENCRYPTION_KEY: z.string().min(1).optional(),
    /** Where GitHub can reach this API from the internet, e.g. https://abc.ngrok.app (no path). */
    API_PUBLIC_URL: z.url().optional(),
    GITHUB_API_URL: z.url().default('https://api.github.com'),
    GITHUB_OAUTH_URL: z.url().default('https://github.com'),

    // AI (Phase 13, ADR-034). Optional: without ANTHROPIC_API_KEY every AI screen says "not
    // configured" and the rest of the application is unaffected. The key stays on the server.
    ANTHROPIC_API_KEY: z.string().min(1).optional(),
    ANTHROPIC_API_URL: z.url().default('https://api.anthropic.com'),
    AI_MODEL: z.string().min(1).max(100).default('claude-sonnet-5-5'),
    AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
    AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(50).max(4000).default(700),
    AI_USER_REQUESTS_PER_10_MIN: z.coerce.number().int().min(1).max(1000).default(20),
    AI_ORG_REQUESTS_PER_HOUR: z.coerce.number().int().min(1).max(100_000).default(200),
  })
  .superRefine((env, ctx) => {
    if (env.RETENTION_MAX_ROWS_PER_RUN < env.RETENTION_BATCH_SIZE) {
      ctx.addIssue({
        code: 'custom',
        path: ['RETENTION_MAX_ROWS_PER_RUN'],
        message: 'RETENTION_MAX_ROWS_PER_RUN must be at least RETENTION_BATCH_SIZE',
      });
    }
    if (env.S3_ENDPOINT && (!env.S3_ACCESS_KEY || !env.S3_SECRET_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['S3_ACCESS_KEY'],
        message: 'S3_ACCESS_KEY and S3_SECRET_KEY are required when S3_ENDPOINT is set',
      });
    }
    const github = [
      'GITHUB_CLIENT_ID',
      'GITHUB_CLIENT_SECRET',
      'GITHUB_TOKEN_ENCRYPTION_KEY',
      'API_PUBLIC_URL',
    ] as const;
    if (github.some((k) => env[k])) {
      for (const k of github) {
        if (!env[k]) {
          ctx.addIssue({
            code: 'custom',
            path: [k],
            message: `${k} is required when any GitHub setting is configured`,
          });
        }
      }
      const key = env.GITHUB_TOKEN_ENCRYPTION_KEY;
      if (key && Buffer.from(key, 'base64').length !== 32) {
        ctx.addIssue({
          code: 'custom',
          path: ['GITHUB_TOKEN_ENCRYPTION_KEY'],
          message: 'GITHUB_TOKEN_ENCRYPTION_KEY must be 32 random bytes, base64 encoded',
        });
      }
      if (
        env.NODE_ENV === 'production' &&
        env.API_PUBLIC_URL &&
        !env.API_PUBLIC_URL.startsWith('https://')
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['API_PUBLIC_URL'],
          message: 'API_PUBLIC_URL must use https in production',
        });
      }
    }
    if (env.NODE_ENV === 'production') {
      if (!env.WEB_ORIGIN.startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEB_ORIGIN'],
          message:
            'WEB_ORIGIN must be the public https:// address of the site in production (login cookies are Secure-only there)',
        });
      }
      if (env.COOKIE_SECURE === 'false') {
        ctx.addIssue({
          code: 'custom',
          path: ['COOKIE_SECURE'],
          message: 'COOKIE_SECURE=false is not allowed in production (cookies must be https only)',
        });
      }
      if (!env.REFRESH_RECOVERY_SECRET || env.REFRESH_RECOVERY_SECRET.startsWith('change-me')) {
        ctx.addIssue({
          code: 'custom',
          path: ['REFRESH_RECOVERY_SECRET'],
          message: 'REFRESH_RECOVERY_SECRET is required in production (generate a real secret)',
        });
      }
    }
    if (env.NODE_ENV === 'production' && env.JWT_ACCESS_SECRET.startsWith('change-me')) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_ACCESS_SECRET'],
        message: 'JWT_ACCESS_SECRET still has the example value; generate a real secret',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return result.data;
}
