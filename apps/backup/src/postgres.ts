/**
 * PostgreSQL through its own command-line tools (pg_dump, pg_restore, psql), which the backup image
 * takes from the same pinned image as the database server. The connection is passed in PG*
 * environment variables, never on the command line, so a password never shows in a process list.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { ConfigError } from './errors';
import {
  acquireMaintenanceLock,
  type AcquireOptions,
  type LockTimings,
  type MaintenanceLock,
} from './maintenance-lock';

export interface Database {
  /** Host and database name, for logs. Never contains the password. */
  readonly description: string;
  /**
   * A custom-format dump. The stream fails (it does not just end) if pg_dump fails. If `signal` aborts
   * (the maintenance lock was lost), pg_dump is killed and the stream fails with the signal's reason.
   */
  dump(signal?: AbortSignal): Readable;
  /**
   * Restores a custom-format dump in ONE transaction: it applies completely or not at all. If `signal`
   * aborts, pg_restore is killed (the server rolls the transaction back) and the call fails with the reason.
   */
  restore(input: Readable, replaceExisting: boolean, signal?: AbortSignal): Promise<void>;
  /**
   * Takes the maintenance lock of this database (ADR-041, decision 11(a)), waiting up to `waitMs`, and
   * holds it on a dedicated session until `release()`. Throws if it cannot be taken.
   */
  acquireMaintenanceLock(options: AcquireOptions): Promise<MaintenanceLock>;
  isEmpty(): Promise<boolean>;
  appliedMigrations(): Promise<string[]>;
  serverVersion(): Promise<string>;
}

export interface Connection {
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
  sslmode?: string;
}

export function parseDatabaseUrl(url: string): Connection {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError('the database URL is not valid');
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new ConfigError('the database URL must start with postgresql://');
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!parsed.hostname || !database)
    throw new ConfigError('the database URL needs a host and a database name');
  const sslmode = parsed.searchParams.get('sslmode') ?? undefined;
  return {
    host: parsed.hostname,
    port: parsed.port || '5432',
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database,
    ...(sslmode ? { sslmode } : {}),
  };
}

export function connectionEnv(
  connection: Connection,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    PATH: base['PATH'],
    PGHOST: connection.host,
    PGPORT: connection.port,
    PGUSER: connection.user,
    PGPASSWORD: connection.password,
    PGDATABASE: connection.database,
    PGCONNECT_TIMEOUT: '15',
    ...(connection.sslmode ? { PGSSLMODE: connection.sslmode } : {}),
  };
}

function watch(child: ChildProcess, name: string): { done: Promise<void> } {
  const tail: Buffer[] = [];
  let tailBytes = 0;
  child.stderr?.on('data', (chunk: Buffer) => {
    tail.push(chunk);
    tailBytes += chunk.length;
    while (tailBytes > 4096 && tail.length > 1) tailBytes -= tail.shift()!.length;
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', (error) => reject(new Error(`${name} could not start: ${error.message}`)));
    child.once('close', (code, signal) => {
      if (code === 0) return resolve();
      const text = Buffer.concat(tail).toString('utf8').trim().split('\n').slice(-5).join(' | ');
      reject(new Error(`${name} failed (${signal ?? `exit ${code}`})${text ? `: ${text}` : ''}`));
    });
  });
  // The caller decides whether a failure matters; never leave it unhandled.
  done.catch(() => undefined);
  return { done };
}

export class PostgresTools implements Database {
  readonly description: string;
  private readonly connection: Connection;

  constructor(
    url: string,
    private readonly bins = { pgDump: 'pg_dump', pgRestore: 'pg_restore', psql: 'psql' },
    /** Timings of the maintenance lock's session (defaults in maintenance-lock.ts; tests shorten them). */
    private readonly lockTimings: Partial<LockTimings> = {},
  ) {
    this.connection = parseDatabaseUrl(url);
    this.description = `${this.connection.host}:${this.connection.port}/${this.connection.database}`;
  }

  dump(signal?: AbortSignal): Readable {
    const child = spawn(
      this.bins.pgDump,
      ['--format=custom', '--no-owner', '--no-acl', '--lock-wait-timeout=60000'],
      { env: connectionEnv(this.connection), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const out = new PassThrough();
    const { done } = watch(child, 'pg_dump');
    child.stdout!.pipe(out, { end: false });
    child.stdout!.once('end', () => {
      done.then(
        () => out.end(),
        (error: Error) => out.destroy(error),
      );
    });
    child.once('error', (error) =>
      out.destroy(new Error(`pg_dump could not start: ${error.message}`)),
    );
    out.once('close', () => child.kill());
    // The lock this dump depends on was lost: stop reading the database at once.
    // (A consumer that has already given up must not turn the stop into an uncaught 'error' event.)
    out.on('error', () => undefined);
    const stop = () => {
      if (out.destroyed) return; // finished or already stopped
      child.kill('SIGKILL');
      out.destroy(
        signal?.reason instanceof Error ? signal.reason : new Error('pg_dump was stopped'),
      );
    };
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    out.once('close', () => signal?.removeEventListener('abort', stop));
    return out;
  }

  acquireMaintenanceLock(options: AcquireOptions): Promise<MaintenanceLock> {
    return acquireMaintenanceLock(
      { bin: this.bins.psql, env: connectionEnv(this.connection) },
      { ...options, timings: { ...this.lockTimings, ...options.timings } },
    );
  }

  async restore(input: Readable, replaceExisting: boolean, signal?: AbortSignal): Promise<void> {
    const args = [
      '--single-transaction',
      '--exit-on-error',
      '--no-owner',
      '--no-acl',
      `--dbname=${this.connection.database}`,
      ...(replaceExisting ? ['--clean', '--if-exists'] : []),
    ];
    const child = spawn(this.bins.pgRestore, args, {
      env: connectionEnv(this.connection),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    const { done } = watch(child, 'pg_restore');
    let inputError: Error | undefined;
    input.once('error', (error) => {
      inputError = error;
      child.stdin!.destroy();
    });
    // The lock this restore depends on was lost: stop writing at once (the single transaction rolls back).
    const stop = () => {
      inputError =
        signal?.reason instanceof Error ? signal.reason : new Error('pg_restore was stopped');
      child.kill('SIGKILL');
      child.stdin!.destroy();
    };
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    child.stdin!.on('error', () => undefined); // the exit status tells the story
    input.pipe(child.stdin!);
    try {
      await done;
    } catch (error) {
      throw inputError ?? error;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
    if (inputError) throw inputError;
  }

  private async query(sql: string): Promise<string[]> {
    const child = spawn(this.bins.psql, ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
      env: connectionEnv(this.connection),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const { done } = watch(child, 'psql');
    const chunks: Buffer[] = [];
    child.stdout!.on('data', (chunk: Buffer) => chunks.push(chunk));
    await done;
    return Buffer.concat(chunks)
      .toString('utf8')
      .split('\n')
      .filter((line) => line !== '');
  }

  async isEmpty(): Promise<boolean> {
    const rows = await this.query(
      `select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
         and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')`,
    );
    return rows[0] === '0';
  }

  async appliedMigrations(): Promise<string[]> {
    return this.query(
      `select migration_name from _prisma_migrations
       where finished_at is not null and rolled_back_at is null order by migration_name`,
    );
  }

  async serverVersion(): Promise<string> {
    return (await this.query('show server_version'))[0] ?? 'unknown';
  }
}
