import dotenv from 'dotenv';
import path from 'node:path';

/**
 * The browser tests run their OWN stack, on their own ports, against their own database, so they
 * never touch a running development stack or its data.
 */
export const ROOT = path.resolve(__dirname, '../..');
export const E2E_DB = 'worksync_e2e';
export const PORTS = { api: 4100, collab: 4101, web: 4173 } as const;
export const WEB_URL = `http://localhost:${PORTS.web}`;
export const API_URL = `http://localhost:${PORTS.api}`;
export const CSRF = { 'X-Requested-With': 'worksync' } as const;

dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });

/** Same server and credentials as DATABASE_URL, but the e2e database. */
export function databaseUrl(database = E2E_DB): string {
  const base = process.env.DATABASE_URL;
  if (!base) throw new Error('DATABASE_URL missing. Copy .env.example to .env first.');
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

/** Settings for every process of the stack. Values already in the environment win over .env. */
export function stackEnv(): Record<string, string> {
  const env = process.env;
  return {
    PATH: env.PATH ?? '',
    NODE_ENV: 'test',
    LOG_LEVEL: 'warn',
    DATABASE_URL: databaseUrl(),
    REDIS_URL: env.REDIS_URL ?? 'redis://localhost:6379',
    JWT_ACCESS_SECRET: env.JWT_ACCESS_SECRET ?? '',
    REFRESH_RECOVERY_SECRET:
      env.REFRESH_RECOVERY_SECRET ?? 'e2e-only-refresh-recovery-secret-0123456789',
    API_PORT: String(PORTS.api),
    COLLABORATION_PORT: String(PORTS.collab),
    COLLABORATION_ADDRESS: '127.0.0.1',
    WEB_ORIGIN: WEB_URL,
    COOKIE_SECURE: 'false',
    THROTTLE_DISABLED: 'true',
    // the browser tests do not need the worker's health endpoint (and must not fight over its port)
    WORKER_HEALTH_PORT: '0',
    QUEUE_PREFIX: `wse2e-${process.pid}`,
    // the web server forwards /api and /collab to this stack
    WORKSYNC_API_URL: API_URL,
    WORKSYNC_COLLAB_URL: `ws://127.0.0.1:${PORTS.collab}`,
  };
}
