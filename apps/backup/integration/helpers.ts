import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectionEnv, parseDatabaseUrl, type Connection } from '../src/postgres';

/**
 * The server these tests talk to: the one in DATABASE_URL (or in the repository's .env), but only
 * ever the disposable databases they create themselves. The application's own database is never used.
 */
export function serverConnection(): Connection {
  let url = process.env['DATABASE_URL'];
  if (!url) {
    const env = readFileSync(join(__dirname, '../../../.env'), 'utf8');
    url = /^DATABASE_URL=(.*)$/m
      .exec(env)?.[1]
      ?.trim()
      .replace(/^["']|["']$/g, '');
  }
  if (!url) throw new Error('DATABASE_URL is not set (copy .env.example to .env)');
  return parseDatabaseUrl(url);
}

export function databaseUrl(database: string): string {
  const c = serverConnection();
  return `postgresql://${encodeURIComponent(c.user)}:${encodeURIComponent(c.password)}@${c.host}:${c.port}/${database}`;
}

/** One statement through psql, in a session of its own. Returns trimmed output. */
export function sql(database: string, statement: string): string {
  const env = connectionEnv({ ...serverConnection(), database });
  return execFileSync('psql', ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-c', statement], {
    env,
    encoding: 'utf8',
  }).trim();
}

export function createDatabase(name: string): void {
  if (!/^worksync_lock_[a-z0-9_]+$/.test(name)) throw new Error(`refusing to create ${name}`);
  sql('postgres', `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  sql('postgres', `CREATE DATABASE ${name}`);
}

export function dropDatabase(name: string): void {
  if (!/^worksync_lock_[a-z0-9_]+$/.test(name)) throw new Error(`refusing to drop ${name}`);
  sql('postgres', `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

const KEY = `hashtextextended('worksync:maintenance', 0)`;

/** True if nobody holds the maintenance lock of `database` (it is taken and given back at once). */
export function lockIsFree(database: string): boolean {
  return sql(database, `SELECT pg_try_advisory_lock(${KEY})`) === 't';
}

/** Who holds the maintenance lock of `database`: the application names of the sessions that do. */
export function lockHolders(database: string): string[] {
  const out = sql(
    database,
    `SELECT coalesce(a.application_name, '?') FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
     WHERE l.locktype = 'advisory' AND l.granted AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND ((l.classid::bigint << 32) | l.objid::bigint) = ${KEY}`,
  );
  return out === '' ? [] : out.split('\n');
}

/** Ends every session of `database` whose application_name is `app` (the lock's session). */
export function terminateSessions(database: string, app: string): number {
  return Number(
    sql(
      database,
      `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
       WHERE datname = current_database() AND application_name = '${app}' AND pid <> pg_backend_pid()`,
    ),
  );
}

/** The backend pids of the sessions of `database` named `app`. */
export function backendPids(database: string, app: string): number[] {
  const out = sql(
    database,
    `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = '${app}' AND pid <> pg_backend_pid()`,
  );
  return out === '' ? [] : out.split('\n').map(Number);
}

/**
 * A maintenance lock held by a psql session of the TEST's own (not the code under test), standing in for
 * "another maintenance operation" (a retention run, another backup). Released with `release()`.
 */
export interface ExternalHolder {
  release(): Promise<void>;
}

export async function holdLockExternally(database: string): Promise<ExternalHolder> {
  const child: ChildProcess = spawn('psql', ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1'], {
    env: {
      ...connectionEnv({ ...serverConnection(), database }),
      PGAPPNAME: 'test-external-holder',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const answer = new Promise<string>((resolve, reject) => {
    let text = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
      if (text.includes('\n')) resolve(text.trim());
    });
    child.once('error', reject);
    child.once('close', () =>
      reject(new Error('the external holder ended before taking the lock')),
    );
  });
  child.stdin!.write(`SELECT 'GOT ' || pg_try_advisory_lock(${KEY})::text;\n`);
  const reply = await answer;
  if (reply !== 'GOT true') {
    child.kill('SIGKILL');
    throw new Error(`the external holder could not take the lock: ${reply}`);
  }
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      await new Promise<void>((resolve) => {
        child.once('close', () => resolve());
        child.stdin!.end(); // end of input: psql exits, the session ends, the lock is gone
      });
    },
  };
}

export const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits (bounded) until `check()` is true. */
export async function until(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await sleepMs(50);
  }
}
