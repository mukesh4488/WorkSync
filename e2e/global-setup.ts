import { spawn, execSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { Client } from 'pg';
import { databaseUrl, E2E_DB, ROOT, stackEnv } from './support/stack';

let worker: ChildProcess | undefined;

/**
 * Before the browser tests: a fresh database with every migration applied, and the background
 * worker (it has no web address, so Playwright cannot start it as a web server).
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const admin = new Client({ connectionString: databaseUrl('postgres') });
  await admin.connect();
  try {
    // E2E_DB is a constant of this file, never user input.
    await admin.query(`DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${E2E_DB}`);
  } finally {
    await admin.end();
  }
  execSync('npx prisma migrate deploy', {
    cwd: path.join(ROOT, 'packages/database'),
    env: { ...process.env, DATABASE_URL: databaseUrl() },
    stdio: 'pipe',
  });

  worker = spawn('node', ['dist/worker.js'], {
    cwd: path.join(ROOT, 'apps/api'),
    env: { ...stackEnv(), LOG_LEVEL: 'warn' },
    stdio: 'inherit',
  });
  worker.on('exit', (code) => {
    if (code && code !== 143) console.error(`The test worker stopped early (exit ${code}).`);
  });

  return async () => {
    worker?.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  };
}
