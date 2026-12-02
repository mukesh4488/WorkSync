import dotenv from 'dotenv';
import path from 'node:path';

export const ROOT_DIR = path.resolve(__dirname, '../../..');
export const TEST_DB_NAME = 'worksync_test';

/** Same server and credentials as the dev database, but a different database name. */
export function getTestDatabaseUrl(): string {
  dotenv.config({ path: path.join(ROOT_DIR, '.env'), quiet: true });
  const base = process.env.DATABASE_URL;
  if (!base) throw new Error('DATABASE_URL missing. Copy .env.example to .env first.');
  const url = new URL(base);
  url.pathname = `/${TEST_DB_NAME}`;
  return url.toString();
}

export function getAdminDatabaseUrl(): string {
  const url = new URL(getTestDatabaseUrl());
  url.pathname = '/postgres';
  return url.toString();
}
