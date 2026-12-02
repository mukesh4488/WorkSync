import { execSync } from 'node:child_process';
import path from 'node:path';
import { Client } from 'pg';
import { getAdminDatabaseUrl, getTestDatabaseUrl, ROOT_DIR, TEST_DB_NAME } from './test-database';

/** Runs once before all e2e tests: creates worksync_test if needed and applies migrations. */
export default async function globalSetup(): Promise<void> {
  const admin = new Client({ connectionString: getAdminDatabaseUrl() });
  await admin.connect();
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      TEST_DB_NAME,
    ]);
    if (exists.rowCount === 0) {
      // Database names cannot be bound parameters; TEST_DB_NAME is a constant, not user input.
      await admin.query(`CREATE DATABASE ${TEST_DB_NAME}`);
    }
  } finally {
    await admin.end();
  }

  execSync('npx prisma migrate deploy', {
    cwd: path.join(ROOT_DIR, 'packages/database'),
    env: { ...process.env, DATABASE_URL: getTestDatabaseUrl() },
    stdio: 'pipe',
  });
}
