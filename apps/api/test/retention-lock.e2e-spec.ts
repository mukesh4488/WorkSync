import type { INestApplication } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import { Client } from 'pg';
import { runBackup } from '../../backup/src/backup';
import { MaintenanceLockError as BackupLockError } from '../../backup/src/errors';
import { acquireMaintenanceLock as acquireBackupLock } from '../../backup/src/maintenance-lock';
import { silentLogger } from '../../backup/src/log';
import { MemoryObjectStore } from '../../backup/src/objectStore';
import { PostgresTools } from '../../backup/src/postgres';
import {
  MAINTENANCE_LOCK_NAME,
  MaintenanceLockError,
  MaintenanceLockLostError,
  RETENTION_RUN_LOCK_NAME,
  tryAcquireMaintenanceLock,
} from '../src/retention/maintenance-lock';
import { MAINTENANCE_LOCK_NAME as BACKUP_LOCK_NAME } from '../../backup/src/maintenance-lock';
import { pruneCompletedOutboxBatch, type Transactional } from '../src/retention/outbox-prune';
import { PrismaService } from '../src/prisma/prisma.service';
import { RetentionConfig } from '../src/retention/retention.config';
import {
  RETENTION_AUDIT_ACTION,
  RETENTION_REASONS,
  RetentionService,
} from '../src/retention/retention.service';
import { createTestApp, resetDatabase } from './helpers';
import type { Prisma } from '@worksync/database';

/**
 * Data retention, steps S4 and S4R (ADR-041, decision 11(a)): the maintenance locks, against a REAL PostgreSQL.
 *
 * TWO advisory locks. The RUN key (`worksync:retention-run`) is a session lock on a dedicated connection,
 * held for the whole `apply` run: it keeps two retention runs apart. The SHARED key
 * (`worksync:maintenance`, the backup tool's own key) is a TRANSACTION-scoped try-lock taken as the first
 * statement after the timeouts, inside the very transaction that deletes, so a backup or restore can never
 * hold it while a delete is open, whatever happens to the run's connection.
 *
 * These tests do not read source text and do not mock the database: the locks are real, the "other
 * operation" is a real second session (or the backup tool's own lock code), connections are really
 * terminated and frozen, and a really unreachable server is used.
 *
 * DESTRUCTIVE TESTS (they delete outbox rows), so `beforeAll` refuses any database but the disposable
 * `worksync_test` that `test/setup-env.ts` selects. `RETENTION_DELETE_ENABLED` stays false everywhere
 * else; it is switched on only on the in-memory config object of the app under test, per test.
 */
describe('Retention maintenance lock (e2e, real PostgreSQL, disposable database)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let service: RetentionService;
  let config: RetentionConfig;
  let orgId: string;
  let clients: Client[] = [];
  let servers: Server[] = [];
  const original = { batch: 0, cap: 0, deleteEnabled: false, databaseUrl: '' };
  const URL = () => process.env.DATABASE_URL!;
  const RUN = `hashtextextended('${RETENTION_RUN_LOCK_NAME}', 0)`;
  const SHARED = `hashtextextended('${MAINTENANCE_LOCK_NAME}', 0)`;

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  async function until(check: () => Promise<boolean>, ms: number, what: string) {
    const deadline = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
      await sleep(50);
    }
  }

  async function connect(applicationName = 'retention-lock-test') {
    const c = new Client({ connectionString: URL(), application_name: applicationName });
    await c.connect();
    clients.push(c);
    return c;
  }

  /** Is the lock free RIGHT NOW? Tries it from a separate session and gives it straight back. */
  async function lockIsFree(key: string = RUN): Promise<boolean> {
    const c = await connect('retention-lock-probe');
    const got = (await c.query(`SELECT pg_try_advisory_lock(${key}) AS "got"`)).rows[0].got;
    if (got) await c.query(`SELECT pg_advisory_unlock(${key})`);
    await c.end();
    clients = clients.filter((x) => x !== c);
    return got === true;
  }

  /** The sessions that hold the lock (name, pid), straight from pg_locks. */
  async function holders(key: string = RUN): Promise<{ app: string; pid: number }[]> {
    const c = await connect('retention-lock-probe');
    const rows = (
      await c.query(
        `SELECT a.application_name AS app, l.pid
           FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
            AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND ((l.classid::bigint << 32) | l.objid::bigint) = ${key}`,
      )
    ).rows as { app: string; pid: number }[];
    return rows;
  }

  /** The lock's own session, by name. */
  const lockSessionPids = async () =>
    (await holders()).filter((h) => h.app === 'worksync-retention-lock').map((h) => h.pid);

  /** Another operation, as a bare second session that holds the lock until released. */
  async function holdElsewhere(key: string = RUN) {
    const c = await connect('some-other-maintenance-operation');
    const got = (await c.query(`SELECT pg_try_advisory_lock(${key}) AS "got"`)).rows[0].got;
    expect(got).toBe(true);
    return {
      release: async () => {
        await c.query(`SELECT pg_advisory_unlock(${key})`);
      },
    };
  }

  /**
   * Run every batch's real transaction (real `pruneCompletedOutboxBatch`, real Prisma), but let a test act
   * INSIDE it: `afterDelete` runs once the DELETE has run and before the transaction commits;
   * `beforeDelete` runs after the shared key was taken and before the DELETE statement is issued.
   */
  function insideBatches(hooks: {
    afterDelete?: (batch: number) => Promise<void>;
    beforeDelete?: (tx: Prisma.TransactionClient, batch: number) => Promise<void>;
  }) {
    let batch = 0;
    return jest
      .spyOn(
        service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> },
        'pruneBatch',
      )
      .mockImplementation((cutoff, limit) => {
        batch += 1;
        const n = batch;
        const db: Transactional = {
          $transaction: (fn, options) =>
            prisma.$transaction(async (tx) => {
              const seen = {
                $executeRawUnsafe: tx.$executeRawUnsafe.bind(tx),
                $queryRaw: tx.$queryRaw.bind(tx),
                $executeRaw: async (...args: unknown[]) => {
                  await hooks.beforeDelete?.(tx, n);
                  return (tx.$executeRaw as (...a: unknown[]) => Promise<number>)(...args);
                },
              };
              const result = await fn(seen as never);
              await hooks.afterDelete?.(n);
              return result;
            }, options),
        };
        return pruneCompletedOutboxBatch(db, cutoff, limit);
      });
  }

  /** Backends that are inside an open transaction right now (state "idle in transaction"), by pid. */
  async function openTransactions(): Promise<number[]> {
    const c = await connect('retention-lock-probe');
    return (
      await c.query(
        `SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND state = 'idle in transaction' AND xact_start IS NOT NULL`,
      )
    ).rows.map((r) => r.pid as number);
  }

  const pruneBatchOf = () =>
    (service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> }).pruneBatch.bind(
      service,
    );
  const spyPrune = (
    impl: (
      real: (c: Date, l: number) => Promise<number>,
    ) => (c: Date, l: number) => Promise<number>,
  ) => {
    const real = pruneBatchOf();
    return jest
      .spyOn(
        service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> },
        'pruneBatch',
      )
      .mockImplementation(impl(real));
  };

  async function bulkEligible(count: number) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "outbox_events" ("id","organizationId","type","payload","dedupeKey","status","attempts","createdAt","completedAt")
       SELECT gen_random_uuid(), '${orgId}'::uuid, 'test.retention', '{}'::jsonb, 'bulk-' || i, 'COMPLETED', 1,
              now() - interval '100 days', now() - interval '40 days' - i * interval '1 millisecond'
       FROM generate_series(1, ${count}) i`,
    );
  }
  const outboxCount = () => prisma.outboxEvent.count();
  const audits = () =>
    prisma.auditLog.findMany({ where: { action: RETENTION_AUDIT_ACTION }, orderBy: { id: 'asc' } });
  const outcomes = async () =>
    (await audits()).map((a) => (a.metadata as { outcome?: string } | null)?.outcome);
  const enable = () => {
    config.deleteEnabled = true;
  };
  const limits = (batchSize: number, maxRowsPerRun: number) => {
    config.batchSize = batchSize;
    config.maxRowsPerRun = maxRowsPerRun;
  };

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    service = app.get(RetentionService);
    config = app.get(RetentionConfig);
    const db = (await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS "db"`)[0]!.db;
    if (db !== 'worksync_test') {
      await app.close();
      throw new Error(`Destructive retention tests refuse to run on database "${db}"`);
    }
    original.batch = config.batchSize;
    original.cap = config.maxRowsPerRun;
    original.deleteEnabled = config.deleteEnabled;
    original.databaseUrl = config.databaseUrl;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await resetDatabase(app);
    const user = await prisma.user.create({
      data: { email: `lock-${randomUUID()}@example.test`, name: 'lock', passwordHash: 'x' },
    });
    orgId = (
      await prisma.organization.create({
        data: { name: 'Lock', slug: `lock-${randomUUID().slice(0, 8)}`, ownerId: user.id },
      })
    ).id;
    config.deleteEnabled = false;
    config.batchSize = original.batch;
    config.maxRowsPerRun = original.cap;
    config.databaseUrl = original.databaseUrl;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const c of clients) await c.end().catch(() => undefined);
    clients = [];
    for (const s of servers) s.close();
    servers = [];
    config.deleteEnabled = original.deleteEnabled;
    config.batchSize = original.batch;
    config.maxRowsPerRun = original.cap;
    config.databaseUrl = original.databaseUrl;
    // Nothing may be left holding the lock between tests.
    await until(lockIsFree, 8000, 'the retention run lock to be free after the test');
    await until(
      () => lockIsFree(SHARED),
      8000,
      'the shared maintenance lock to be free after the test',
    );
  });

  describe('the lock itself, on its own dedicated connection', () => {
    it('is really held in the database by a named session until released, then gone', async () => {
      const result = await tryAcquireMaintenanceLock(URL());
      if (!result.acquired) throw new Error('expected the lock to be free');
      const mine = await lockSessionPids();
      expect(mine).toHaveLength(1);
      expect(await lockIsFree()).toBe(false);
      await result.lock.assertHeld();
      await result.lock.release();
      expect(await lockSessionPids()).toEqual([]);
      expect(await lockIsFree()).toBe(true);
      // The connection is closed, not just unlocked.
      await until(
        async () =>
          (
            await (
              await connect()
            ).query(
              `SELECT 1 FROM pg_stat_activity WHERE application_name = 'worksync-retention-lock'`,
            )
          ).rowCount === 0,
        5000,
        "the lock's connection to close",
      );
    });

    it('is not on the application pool: its session is separate from every Prisma connection', async () => {
      const result = await tryAcquireMaintenanceLock(URL());
      if (!result.acquired) throw new Error('expected the lock to be free');
      try {
        const [pid] = await lockSessionPids();
        const other = (
          await prisma.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS "pid"`
        )[0]!.pid;
        expect(pid).not.toBe(other);
      } finally {
        await result.lock.release();
      }
    });

    it('reports "busy" (not an error) when another session holds it, and leaves no connection behind', async () => {
      const other = await holdElsewhere();
      const result = await tryAcquireMaintenanceLock(URL());
      expect(result).toEqual({ acquired: false });
      await sleep(200);
      const c = await connect();
      const left = await c.query(
        `SELECT 1 FROM pg_stat_activity WHERE application_name = 'worksync-retention-lock'`,
      );
      expect(left.rowCount).toBe(0);
      await other.release();
    });

    it('of 8 simultaneous attempts exactly one wins, in each of 3 rounds', async () => {
      for (let round = 0; round < 3; round++) {
        const results = await Promise.all(
          Array.from({ length: 8 }, () => tryAcquireMaintenanceLock(URL())),
        );
        const winners = results.filter((r) => r.acquired);
        expect(winners).toHaveLength(1);
        expect(results.filter((r) => !r.acquired)).toHaveLength(7);
        for (const r of winners) if (r.acquired) await r.lock.release();
      }
    });

    it('a terminated session is a LOST lock: assertHeld throws, and the lock is really free', async () => {
      const result = await tryAcquireMaintenanceLock(URL());
      if (!result.acquired) throw new Error('expected the lock to be free');
      const [pid] = await lockSessionPids();
      const c = await connect();
      await c.query('SELECT pg_terminate_backend($1)', [pid]);
      await until(lockIsFree, 5000, 'the terminated session to free the lock');
      await expect(result.lock.assertHeld()).rejects.toBeInstanceOf(MaintenanceLockLostError);
      await expect(result.lock.assertHeld()).rejects.toBeInstanceOf(MaintenanceLockLostError);
      await result.lock.release(); // safe, and silent
    });

    it('a frozen database session (no answer) is a lost lock within the query timeout, never "still held"', async () => {
      const result = await tryAcquireMaintenanceLock(URL(), {
        queryTimeoutMs: 1500,
        closeTimeoutMs: 500,
      });
      if (!result.acquired) throw new Error('expected the lock to be free');
      const [pid] = await lockSessionPids();
      process.kill(pid!, 'SIGSTOP');
      try {
        const started = Date.now();
        await expect(result.lock.assertHeld()).rejects.toBeInstanceOf(MaintenanceLockLostError);
        expect(Date.now() - started).toBeLessThan(6000);
      } finally {
        process.kill(pid!, 'SIGCONT');
      }
      await result.lock.release();
    });

    it('a server that never answers is an ERROR (state unknown), not "busy" and not "free"', async () => {
      const blackhole = createServer(() => undefined); // accepts, never speaks
      servers.push(blackhole);
      await new Promise<void>((resolve) => blackhole.listen(0, '127.0.0.1', resolve));
      const port = (blackhole.address() as { port: number }).port;
      const started = Date.now();
      await expect(
        tryAcquireMaintenanceLock(`postgresql://u:p@127.0.0.1:${port}/db`, {
          connectTimeoutMs: 800,
        }),
      ).rejects.toBeInstanceOf(MaintenanceLockError);
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it('an unreachable port, a wrong password and a missing database are all errors, never "free"', async () => {
      const u = new globalThis.URL(URL());
      const closed = new globalThis.URL(URL());
      closed.port = '1';
      const badPassword = new globalThis.URL(URL());
      badPassword.password = 'definitely-not-the-password';
      const noDatabase = new globalThis.URL(URL());
      noDatabase.pathname = '/worksync_no_such_database';
      for (const url of [closed, badPassword, noDatabase]) {
        await expect(
          tryAcquireMaintenanceLock(url.toString(), { connectTimeoutMs: 2000 }),
        ).rejects.toBeInstanceOf(MaintenanceLockError);
      }
      expect(u.pathname).toContain('worksync_test');
    });
  });

  describe('retention apply holds the RUN lock for the whole run', () => {
    beforeEach(() => enable());

    it('holds it during every batch and gives it back after the final audit; the shared key is NOT held between batches', async () => {
      await bulkEligible(35);
      limits(10, 100);
      const seen: { free: boolean; sessions: number; sharedFree: boolean }[] = [];
      spyPrune((real) => async (cutoff, limit) => {
        seen.push({
          free: await lockIsFree(),
          sessions: (await lockSessionPids()).length,
          sharedFree: await lockIsFree(SHARED),
        });
        return real(cutoff, limit);
      });
      const report = await service.run('apply');
      expect(report).toMatchObject({ outcome: 'completed', maintenanceLock: 'held' });
      expect(report.deleted.outbox).toBe(35);
      expect(report.batchesRun).toBe(4);
      expect(seen).toHaveLength(4);
      for (const s of seen) expect(s).toEqual({ free: false, sessions: 1, sharedFree: true });
      expect(await lockIsFree()).toBe(true);
      expect(await lockIsFree(SHARED)).toBe(true);
      expect(await outcomes()).toEqual(['started', 'completed']);
    });

    it('is held while the started audit and the final audit are written', async () => {
      await bulkEligible(3);
      const during: boolean[] = [];
      const realAudit = (
        service as unknown as { audit: (m: object) => Promise<string> }
      ).audit.bind(service);
      jest
        .spyOn(service as unknown as { audit: (m: object) => Promise<string> }, 'audit')
        .mockImplementation(async (metadata) => {
          during.push(!(await lockIsFree()));
          return realAudit(metadata);
        });
      await service.run('apply');
      expect(during).toEqual([true, true]);
    });

    it('the lock was taken BEFORE anything was announced or deleted', async () => {
      await bulkEligible(3);
      const order: string[] = [];
      const realAudit = (
        service as unknown as { audit: (m: object) => Promise<string> }
      ).audit.bind(service);
      jest
        .spyOn(service as unknown as { audit: (m: object) => Promise<string> }, 'audit')
        .mockImplementation(async (metadata) => {
          order.push(`audit:${(await lockSessionPids()).length ? 'locked' : 'unlocked'}`);
          return realAudit(metadata);
        });
      await service.run('apply');
      expect(order[0]).toBe('audit:locked');
    });

    it('when another retention run holds the RUN lock: skipped, audited, nothing deleted, no "started" entry', async () => {
      await bulkEligible(20);
      const other = await holdElsewhere();
      const prune = spyPrune((real) => real);
      const report = await service.run('apply');
      expect(report).toMatchObject({
        outcome: 'skipped',
        maintenanceLock: 'busy',
        reason: RETENTION_REASONS.lockBusy,
        deleted: { outbox: 0, refreshTokens: 0 },
        batchesRun: 0,
      });
      expect(prune).not.toHaveBeenCalled();
      expect(await outboxCount()).toBe(20);
      expect(await outcomes()).toEqual(['skipped']);
      // The other holder is undisturbed.
      expect((await holders()).map((h) => h.app)).toEqual(['some-other-maintenance-operation']);
      await other.release();
    });

    it('once the other operation lets go, the next run proceeds', async () => {
      await bulkEligible(20);
      const other = await holdElsewhere();
      expect((await service.run('apply')).outcome).toBe('skipped');
      await other.release();
      const report = await service.run('apply');
      expect(report).toMatchObject({ outcome: 'completed', maintenanceLock: 'held' });
      expect(await outboxCount()).toBe(0);
    });

    it('a lock that cannot be taken or checked FAILS the run: audited failure, nothing deleted', async () => {
      await bulkEligible(20);
      jest
        .spyOn(
          service as unknown as { acquireMaintenanceLock: () => Promise<never> },
          'acquireMaintenanceLock',
        )
        .mockRejectedValue(new MaintenanceLockError('state unknown'));
      const prune = spyPrune((real) => real);
      await expect(service.run('apply')).rejects.toBeInstanceOf(MaintenanceLockError);
      expect(prune).not.toHaveBeenCalled();
      expect(await outboxCount()).toBe(20);
      expect(await outcomes()).toEqual(['failed']);
    });

    it('a really unreachable database for the lock connection blocks deletion (fail closed)', async () => {
      await bulkEligible(20);
      const closed = new globalThis.URL(URL());
      closed.port = '1';
      config.databaseUrl = closed.toString(); // only the LOCK connection uses this; the pool is unaffected
      const prune = spyPrune((real) => real);
      await expect(service.run('apply')).rejects.toBeInstanceOf(MaintenanceLockError);
      expect(prune).not.toHaveBeenCalled();
      expect(await outboxCount()).toBe(20);
      expect(await outcomes()).toEqual(['failed']);
    });

    it('a lock connection that never answers blocks deletion too, and the run does not hang', async () => {
      await bulkEligible(20);
      const blackhole = createServer(() => undefined);
      servers.push(blackhole);
      await new Promise<void>((resolve) => blackhole.listen(0, '127.0.0.1', resolve));
      const port = (blackhole.address() as { port: number }).port;
      config.databaseUrl = `postgresql://u:p@127.0.0.1:${port}/db`;
      const real = jest.requireActual(
        '../src/retention/maintenance-lock',
      ) as typeof import('../src/retention/maintenance-lock');
      jest
        .spyOn(
          service as unknown as { acquireMaintenanceLock: () => Promise<unknown> },
          'acquireMaintenanceLock',
        )
        .mockImplementation(() =>
          real.tryAcquireMaintenanceLock(config.databaseUrl, { connectTimeoutMs: 800 }),
        );
      await expect(service.run('apply')).rejects.toBeInstanceOf(MaintenanceLockError);
      expect(await outboxCount()).toBe(20);
    });

    it('a lock lost BETWEEN batches stops the run: partial counts audited, no further delete, lock gone', async () => {
      await bulkEligible(35);
      limits(10, 100);
      let batches = 0;
      spyPrune((real) => async (cutoff, limit) => {
        const removed = await real(cutoff, limit);
        batches += 1;
        if (batches === 1) {
          const [pid] = await lockSessionPids();
          const c = await connect();
          await c.query('SELECT pg_terminate_backend($1)', [pid]);
          await until(lockIsFree, 5000, 'the lock to be gone');
        }
        return removed;
      });
      await expect(service.run('apply')).rejects.toBeInstanceOf(MaintenanceLockLostError);
      expect(batches).toBe(1); // exactly one batch ran; the lost lock was noticed before the second
      expect(await outboxCount()).toBe(25);
      const trail = await audits();
      expect(trail.map((a) => (a.metadata as { outcome?: string }).outcome)).toEqual([
        'started',
        'failed',
      ]);
      expect(trail[1]!.metadata).toMatchObject({ deleted: { outbox: 10 }, batchesRun: 1 });
      expect(await lockIsFree()).toBe(true);
    });

    it('a frozen lock session between batches also stops the run', async () => {
      await bulkEligible(35);
      limits(10, 100);
      // A short query timeout for the run's lock, so the test is fast.
      const real = jest.requireActual(
        '../src/retention/maintenance-lock',
      ) as typeof import('../src/retention/maintenance-lock');
      jest
        .spyOn(
          service as unknown as { acquireMaintenanceLock: () => Promise<unknown> },
          'acquireMaintenanceLock',
        )
        .mockImplementation(() =>
          real.tryAcquireMaintenanceLock(URL(), { queryTimeoutMs: 1500, closeTimeoutMs: 500 }),
        );
      let batches = 0;
      let frozen: number | undefined;
      spyPrune((realPrune) => async (cutoff, limit) => {
        const removed = await realPrune(cutoff, limit);
        batches += 1;
        if (batches === 1) {
          [frozen] = await lockSessionPids();
          process.kill(frozen!, 'SIGSTOP');
        }
        return removed;
      });
      try {
        await expect(service.run('apply')).rejects.toBeInstanceOf(MaintenanceLockLostError);
      } finally {
        if (frozen) process.kill(frozen, 'SIGCONT');
      }
      expect(batches).toBe(1);
      expect(await outboxCount()).toBe(25);
    });

    it('a failing delete gives the lock back', async () => {
      await bulkEligible(20);
      spyPrune(() => async () => {
        throw new Error('delete failed');
      });
      await expect(service.run('apply')).rejects.toThrow('delete failed');
      expect(await lockIsFree()).toBe(true);
      expect(await lockSessionPids()).toEqual([]);
    });

    it('a failing "started" audit gives the lock back and deletes nothing', async () => {
      await bulkEligible(20);
      jest
        .spyOn(service as unknown as { audit: () => Promise<string> }, 'audit')
        .mockRejectedValueOnce(new Error('audit down'));
      await expect(service.run('apply')).rejects.toThrow('audit down');
      expect(await lockIsFree()).toBe(true);
      expect(await outboxCount()).toBe(20);
    });

    it('a failing FINAL audit (rows already gone) still gives the lock back', async () => {
      await bulkEligible(20);
      const realAudit = (
        service as unknown as { audit: (m: object) => Promise<string> }
      ).audit.bind(service);
      let calls = 0;
      jest
        .spyOn(service as unknown as { audit: (m: object) => Promise<string> }, 'audit')
        .mockImplementation(async (metadata) => {
          calls += 1;
          if (calls === 2) throw new Error('final audit down');
          return realAudit(metadata);
        });
      await expect(service.run('apply')).rejects.toThrow('final audit down');
      expect(await lockIsFree()).toBe(true);
    });

    it('shutting down in the middle of a run gives the lock back, and the run then fails closed', async () => {
      await bulkEligible(35);
      limits(10, 100);
      let batches = 0;
      let stop: () => void = () => undefined;
      const reached = new Promise<void>((resolve) => (stop = resolve));
      let proceed: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (proceed = resolve));
      spyPrune((real) => async (cutoff, limit) => {
        const removed = await real(cutoff, limit);
        batches += 1;
        if (batches === 1) {
          stop();
          await gate;
        }
        return removed;
      });
      const run = service.run('apply');
      run.catch(() => undefined);
      await reached;
      expect((await lockSessionPids()).length).toBe(1);
      await service.onModuleDestroy();
      expect(await lockIsFree()).toBe(true);
      proceed();
      await expect(run).rejects.toBeInstanceOf(MaintenanceLockLostError);
      expect(batches).toBe(1);
      expect(await outboxCount()).toBe(25);
    });

    it('two runs started together: exactly one proceeds, the other is skipped, and the rows go once', async () => {
      await bulkEligible(30);
      limits(10, 100);
      let proceed: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (proceed = resolve));
      spyPrune((real) => async (cutoff, limit) => {
        await gate; // the winner sits inside its first batch until the loser has been turned away
        return real(cutoff, limit);
      });
      const first = service.run('apply');
      const second = service.run('apply');
      const loser = await Promise.race([first, second]);
      expect(loser).toMatchObject({ outcome: 'skipped', maintenanceLock: 'busy' });
      proceed();
      const both = await Promise.all([first, second]);
      expect(both.map((r) => r.outcome).sort()).toEqual(['completed', 'skipped']);
      expect(both.reduce((sum, r) => sum + r.deleted.outbox, 0)).toBe(30);
      expect(await outboxCount()).toBe(0);
    });

    it('five runs started together: one winner, four skipped', async () => {
      await bulkEligible(30);
      let proceed: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (proceed = resolve));
      spyPrune((real) => async (cutoff, limit) => {
        await gate;
        return real(cutoff, limit);
      });
      const runs = Array.from({ length: 5 }, () => service.run('apply'));
      for (const r of runs) r.catch(() => undefined);
      await until(
        async () => (await outcomes()).filter((o) => o === 'skipped').length === 4,
        15_000,
        'four skips',
      );
      proceed();
      const all = await Promise.all(runs);
      expect(all.filter((r) => r.outcome === 'completed')).toHaveLength(1);
      expect(all.filter((r) => r.outcome === 'skipped')).toHaveLength(4);
      expect(await outboxCount()).toBe(0);
    });
  });

  describe('runs that must NOT take the lock', () => {
    it('a dry run neither takes it nor minds that somebody else holds it', async () => {
      await bulkEligible(5);
      enable();
      const other = await holdElsewhere();
      const take = jest.spyOn(
        service as unknown as { acquireMaintenanceLock: () => Promise<unknown> },
        'acquireMaintenanceLock',
      );
      const report = await service.run('dry-run');
      expect(report).toMatchObject({ outcome: 'completed', maintenanceLock: 'not-taken' });
      expect(take).not.toHaveBeenCalled();
      expect(await outboxCount()).toBe(5);
      await other.release();
    });

    it('with the switch off, apply is refused before any lock is taken', async () => {
      await bulkEligible(5);
      const take = jest.spyOn(
        service as unknown as { acquireMaintenanceLock: () => Promise<unknown> },
        'acquireMaintenanceLock',
      );
      const report = await service.run('apply');
      expect(report).toMatchObject({ outcome: 'refused', maintenanceLock: 'not-taken' });
      expect(take).not.toHaveBeenCalled();
      expect(await outboxCount()).toBe(5);
    });

    it('nothing eligible: the lock is still taken and given back, and nothing is announced', async () => {
      enable();
      const report = await service.run('apply');
      expect(report).toMatchObject({ outcome: 'completed', maintenanceLock: 'held' });
      expect(await lockIsFree()).toBe(true);
    });
  });

  describe('the SHARED key, taken inside every batch transaction', () => {
    beforeEach(() => enable());

    it('is held by the delete transaction (not by the run lock connection) while it is open, and free right after', async () => {
      await bulkEligible(20);
      limits(50, 100); // one batch
      const during: { sharedFree: boolean; holders: number[]; runPid: number[] } = {
        sharedFree: true,
        holders: [],
        runPid: [],
      };
      let atDelete: boolean | undefined;
      insideBatches({
        // The moment the DELETE statement is about to be issued, the shared key must ALREADY be held.
        beforeDelete: async () => {
          atDelete = await lockIsFree(SHARED);
        },
        afterDelete: async () => {
          during.sharedFree = await lockIsFree(SHARED);
          during.holders = (await holders(SHARED)).map((h) => h.pid);
          during.runPid = await lockSessionPids();
        },
      });
      const report = await service.run('apply');
      expect(report).toMatchObject({ outcome: 'completed', deleted: { outbox: 20 } });
      expect(atDelete).toBe(false); // held BEFORE the DELETE was issued, not just before commit
      expect(during.sharedFree).toBe(false);
      expect(during.holders).toHaveLength(1);
      expect(during.runPid).toHaveLength(1);
      expect(during.holders[0]).not.toBe(during.runPid[0]); // a pool backend, not the run connection
      expect(await lockIsFree(SHARED)).toBe(true);
      expect(await outboxCount()).toBe(0);
    });

    it('a batch that is refused the key deletes NOTHING: audited started then stopped, holder undisturbed', async () => {
      await bulkEligible(35);
      limits(10, 100);
      const other = await holdElsewhere(SHARED);
      const report = await service.run('apply');
      expect(report).toMatchObject({
        outcome: 'stopped',
        reason: RETENTION_REASONS.batchBusy,
        maintenanceLock: 'held',
        deleted: { outbox: 0 },
        batchesRun: 0,
      });
      expect(await outboxCount()).toBe(35);
      expect(await outcomes()).toEqual(['started', 'stopped']);
      expect((await holders(SHARED)).map((h) => h.app)).toEqual([
        'some-other-maintenance-operation',
      ]);
      expect(await lockIsFree()).toBe(true); // the run lock was given back
      await other.release();
      const again = await service.run('apply'); // and the next run simply proceeds
      expect(again).toMatchObject({ outcome: 'completed', deleted: { outbox: 35 } });
    });

    it('a backup that starts BETWEEN batches: earlier batches stay done, the next one refuses, rows stop changing', async () => {
      await bulkEligible(35);
      limits(10, 100);
      let other: { release: () => Promise<void> } | undefined;
      spyPrune((real) => async (cutoff, limit) => {
        const removed = await real(cutoff, limit);
        if (!other) other = await holdElsewhere(SHARED); // "the backup" starts right after batch 1
        return removed;
      });
      const report = await service.run('apply');
      expect(report).toMatchObject({
        outcome: 'stopped',
        reason: RETENTION_REASONS.batchBusy,
        deleted: { outbox: 10 },
        batchesRun: 1,
      });
      const counts = new Set<number>();
      for (let i = 0; i < 6; i++) {
        counts.add(await outboxCount());
        await sleep(50);
      }
      expect([...counts]).toEqual([25]);
      expect(await outcomes()).toEqual(['started', 'stopped']);
      await other!.release();
    });

    it('a delete connection killed in the middle of its transaction: rows intact, key free, run fails and is audited', async () => {
      await bulkEligible(20);
      limits(10, 100);
      insideBatches({
        beforeDelete: async (tx) => {
          // The transaction's own backend dies after it took the shared key, before the DELETE ran.
          await tx.$queryRaw`SELECT pg_terminate_backend(pg_backend_pid())`.catch(() => undefined);
        },
      });
      await expect(service.run('apply')).rejects.toThrow();
      expect(await outboxCount()).toBe(20);
      expect(await outcomes()).toEqual(['started', 'failed']);
      await until(() => lockIsFree(SHARED), 5000, 'the dead transaction to free the shared key');
      expect(await lockIsFree()).toBe(true);
    });

    it('THE RACE: the run lock connection dies while a delete transaction is open; a backup still cannot take the lock until that transaction ends', async () => {
      await bulkEligible(35);
      limits(10, 100);
      let backupDuring: unknown = 'not tried';
      let openDuring: number[] = [];
      let runLockWasFree = false;
      insideBatches({
        afterDelete: async (batch) => {
          if (batch !== 1) return;
          // 1. The delete has run and is NOT committed. Kill the run lock's own session.
          const [pid] = await lockSessionPids();
          const c = await connect();
          await c.query('SELECT pg_terminate_backend($1)', [pid]);
          await until(() => lockIsFree(RUN), 5000, 'the killed run lock session to free its lock');
          runLockWasFree = true;
          openDuring = await openTransactions();
          // 2. The backup tool's real lock code tries the shared key (wait 0).
          backupDuring = await acquireBackupLock(psql(), {
            waitMs: 0,
            log: silentLogger,
            timings: FAST,
          }).then(
            async (lock) => {
              await lock.release();
              return 'ACQUIRED';
            },
            (error: unknown) => error,
          );
        },
      });
      await expect(service.run('apply')).rejects.toBeInstanceOf(MaintenanceLockLostError);
      expect(runLockWasFree).toBe(true); // the premise: the session lock really was gone
      expect(openDuring.length).toBeGreaterThanOrEqual(1); // and the delete transaction was still open
      expect(backupDuring).toBeInstanceOf(BackupLockError); // yet the backup could not start
      // The transaction ended (the batch committed before the lost lock was noticed).
      expect(await outboxCount()).toBe(25);
      await until(() => lockIsFree(SHARED), 5000, 'the shared key to be free once the batch ended');
      const backup = await acquireBackupLock(psql(), {
        waitMs: 0,
        log: silentLogger,
        timings: FAST,
      });
      await backup.release();
    });
  });

  describe('retention runs against each other', () => {
    beforeEach(() => enable());

    it('two runs through real batches: one proceeds, the other is skipped on the RUN key, rows go once', async () => {
      await bulkEligible(30);
      limits(10, 100);
      let proceed: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (proceed = resolve));
      insideBatches({ afterDelete: () => gate });
      const first = service.run('apply');
      const second = service.run('apply');
      first.catch(() => undefined);
      second.catch(() => undefined);
      const loser = await Promise.race([first, second]);
      expect(loser).toMatchObject({ outcome: 'skipped', maintenanceLock: 'busy' });
      proceed();
      const both = await Promise.all([first, second]);
      expect(both.map((r) => r.outcome).sort()).toEqual(['completed', 'skipped']);
      expect(both.reduce((sum, r) => sum + r.deleted.outbox, 0)).toBe(30);
      expect(await outboxCount()).toBe(0);
    });

    it('five simultaneous runs, repeated: exactly one winner each time, and the run cap is never exceeded', async () => {
      limits(10, 25);
      for (let round = 0; round < 2; round++) {
        await bulkEligible(60);
        const runs = Array.from({ length: 5 }, () => service.run('apply'));
        const all = await Promise.all(runs);
        expect(all.filter((r) => r.outcome === 'completed')).toHaveLength(1);
        expect(all.filter((r) => r.outcome === 'skipped')).toHaveLength(4);
        expect(all.reduce((sum, r) => sum + r.deleted.outbox, 0)).toBeLessThanOrEqual(25);
        await prisma.outboxEvent.deleteMany({});
      }
    });
  });

  describe('mixed versions: a retention process from the S4 release (it held the SHARED key for its whole run)', () => {
    beforeEach(() => enable());

    it('an old-style holder makes every new batch refuse; nothing is deleted', async () => {
      await bulkEligible(20);
      const old = await tryAcquireMaintenanceLock(URL(), { name: MAINTENANCE_LOCK_NAME });
      if (!old.acquired) throw new Error('expected the shared key to be free');
      try {
        expect((await holders(SHARED)).map((h) => h.app)).toEqual(['worksync-retention-lock']);
        const report = await service.run('apply');
        expect(report).toMatchObject({
          outcome: 'stopped',
          reason: RETENTION_REASONS.batchBusy,
          deleted: { outbox: 0 },
        });
        expect(await outboxCount()).toBe(20);
      } finally {
        await old.lock.release();
      }
    });

    it('a new batch in flight makes an old-style acquire report busy (not acquired), and it gets the key afterwards', async () => {
      await bulkEligible(20);
      limits(50, 100);
      let during: unknown = 'not tried';
      insideBatches({
        afterDelete: async () => {
          during = await tryAcquireMaintenanceLock(URL(), { name: MAINTENANCE_LOCK_NAME });
        },
      });
      await service.run('apply');
      expect(during).toEqual({ acquired: false });
      const after = await tryAcquireMaintenanceLock(URL(), { name: MAINTENANCE_LOCK_NAME });
      expect(after.acquired).toBe(true);
      if (after.acquired) await after.lock.release();
    });

    it('an old-style holder and a new run use different run keys, so the new run is never mistaken for a second old run', async () => {
      const old = await tryAcquireMaintenanceLock(URL(), { name: MAINTENANCE_LOCK_NAME });
      const fresh = await tryAcquireMaintenanceLock(URL()); // the new run key
      expect(old.acquired).toBe(true);
      expect(fresh.acquired).toBe(true);
      if (old.acquired) await old.lock.release();
      if (fresh.acquired) await fresh.lock.release();
    });

    it('the backup tool and the application hash the same shared lock name', () => {
      expect(BACKUP_LOCK_NAME).toBe(MAINTENANCE_LOCK_NAME);
      expect(MAINTENANCE_LOCK_NAME).not.toBe(RETENTION_RUN_LOCK_NAME);
    });
  });

  describe('runs that must NOT take the lock', () => {
    it('a dry run neither takes it nor minds that somebody else holds it', async () => {
      await bulkEligible(5);
      enable();
      const other = await holdElsewhere();
      const sharedOther = await holdElsewhere(SHARED);
      const take = jest.spyOn(
        service as unknown as { acquireMaintenanceLock: () => Promise<unknown> },
        'acquireMaintenanceLock',
      );
      const report = await service.run('dry-run');
      expect(report).toMatchObject({ outcome: 'completed', maintenanceLock: 'not-taken' });
      expect(take).not.toHaveBeenCalled();
      expect(await outboxCount()).toBe(5);
      await other.release();
      await sharedOther.release();
    });

    it('with the switch off, apply is refused before any lock is taken', async () => {
      await bulkEligible(5);
      const take = jest.spyOn(
        service as unknown as { acquireMaintenanceLock: () => Promise<unknown> },
        'acquireMaintenanceLock',
      );
      const report = await service.run('apply');
      expect(report).toMatchObject({ outcome: 'refused', maintenanceLock: 'not-taken' });
      expect(take).not.toHaveBeenCalled();
      expect(await outboxCount()).toBe(5);
    });

    it('nothing eligible: the run lock is still taken and given back, and nothing is announced', async () => {
      enable();
      const report = await service.run('apply');
      expect(report).toMatchObject({ outcome: 'completed', maintenanceLock: 'held' });
      expect(await lockIsFree()).toBe(true);
    });
  });

  const psql = () => ({
    bin: 'psql',
    env: (() => {
      const u = new globalThis.URL(URL());
      return {
        ...process.env,
        PGHOST: u.hostname,
        PGPORT: u.port || '5432',
        PGUSER: decodeURIComponent(u.username),
        PGPASSWORD: decodeURIComponent(u.password),
        PGDATABASE: u.pathname.slice(1),
      } as NodeJS.ProcessEnv;
    })(),
  });
  const FAST = { pollMs: 100, heartbeatMs: 200, staleMs: 3000, closeMs: 3000 };

  describe('with the backup tool: the SAME shared key, taken by its own code (a psql session)', () => {
    beforeEach(() => enable());

    it('while a backup or restore holds it, retention apply is STOPPED at its first batch and deletes nothing', async () => {
      await bulkEligible(20);
      const backup = await acquireBackupLock(psql(), {
        waitMs: 5000,
        log: silentLogger,
        timings: FAST,
      });
      try {
        const report = await service.run('apply');
        expect(report).toMatchObject({
          outcome: 'stopped',
          reason: RETENTION_REASONS.batchBusy,
          maintenanceLock: 'held',
        });
        expect(await outboxCount()).toBe(20);
        expect((await holders(SHARED)).map((h) => h.app)).toEqual(['worksync-backup-lock']);
      } finally {
        await backup.release();
      }
      expect((await service.run('apply')).outcome).toBe('completed');
      expect(await outboxCount()).toBe(0);
    });

    it('while a delete transaction is open, backup/restore does not start: it fails loudly at once (wait 0)', async () => {
      await bulkEligible(20);
      limits(10, 100);
      let proceed: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (proceed = resolve));
      let inside: () => void = () => undefined;
      const entered = new Promise<void>((resolve) => (inside = resolve));
      insideBatches({
        afterDelete: async () => {
          inside();
          await gate;
        },
      });
      const run = service.run('apply');
      run.catch(() => undefined);
      await entered;
      try {
        await expect(
          acquireBackupLock(psql(), { waitMs: 0, log: silentLogger, timings: FAST }),
        ).rejects.toBeInstanceOf(BackupLockError);
      } finally {
        proceed();
      }
      expect((await run).outcome).toBe('completed');
    });

    it('a waiting backup gets the key the moment the delete transaction ends', async () => {
      await bulkEligible(20);
      limits(50, 100); // one batch, so the run does not need the key again
      let proceed: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (proceed = resolve));
      let inside: () => void = () => undefined;
      const entered = new Promise<void>((resolve) => (inside = resolve));
      insideBatches({
        afterDelete: async () => {
          inside();
          await gate;
        },
      });
      const run = service.run('apply');
      run.catch(() => undefined);
      await entered;
      const waiting = acquireBackupLock(psql(), {
        waitMs: 20_000,
        log: silentLogger,
        timings: FAST,
      });
      await sleep(600); // it is polling, still waiting
      proceed();
      const backup = await waiting;
      try {
        expect((await run).outcome).toBe('completed');
        expect((await holders(SHARED)).map((h) => h.app)).toEqual(['worksync-backup-lock']);
      } finally {
        await backup.release();
      }
    });

    it('while a backup holds the key, three simultaneous runs repeated: the outbox row count never changes', async () => {
      await bulkEligible(30);
      limits(10, 100);
      const backup = await acquireBackupLock(psql(), {
        waitMs: 5000,
        log: silentLogger,
        timings: FAST,
      });
      const counts = new Set<number>();
      let watching = true;
      const watcher = (async () => {
        while (watching) {
          counts.add(await outboxCount());
          await sleep(10);
        }
      })();
      try {
        for (let round = 0; round < 3; round++) {
          const all = await Promise.all(Array.from({ length: 3 }, () => service.run('apply')));
          for (const r of all) {
            expect(['stopped', 'skipped']).toContain(r.outcome);
            expect(r.deleted.outbox).toBe(0);
          }
        }
      } finally {
        watching = false;
        await watcher;
        await backup.release();
      }
      expect([...counts]).toEqual([30]);
      expect((await service.run('apply')).outcome).toBe('completed');
      expect(await outboxCount()).toBe(0);
    });

    it('a real runBackup in progress makes a concurrent retention apply stop with nothing deleted; the backup is intact', async () => {
      await bulkEligible(20);
      const destination = new MemoryObjectStore('memory://offsite');
      let proceed: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (proceed = resolve));
      let inside: () => void = () => undefined;
      const entered = new Promise<void>((resolve) => (inside = resolve));
      const realPut = destination.put.bind(destination);
      destination.put = async (key, body, contentType) => {
        if (!key.endsWith('database.dump.enc')) return realPut(key, body, contentType);
        const wrapped = (async function* () {
          let first = true;
          for await (const chunk of body) {
            if (first) {
              first = false;
              inside(); // pg_dump is mid-way; the backup holds the lock
              await gate;
            }
            yield chunk;
          }
        })();
        return realPut(key, wrapped, contentType);
      };
      const files = new MemoryObjectStore('memory://app-files');
      const backup = runBackup({
        database: new PostgresTools(URL(), undefined, FAST),
        sourceFiles: files,
        destination,
        prefix: 'worksync',
        createBucket: false,
        master: randomBytes(32),
        keyId: 'k1',
        verifyAfter: false,
        lockWaitMs: 20_000,
        log: silentLogger,
      });
      backup.catch(() => undefined);
      try {
        await entered;
        const report = await service.run('apply');
        expect(report).toMatchObject({ outcome: 'stopped', reason: RETENTION_REASONS.batchBusy });
        expect(await outboxCount()).toBe(20);
      } finally {
        proceed();
      }
      await backup;
      // Backup finished (lock released before its files phase); retention can now run.
      expect((await service.run('apply')).outcome).toBe('completed');
      expect(await outboxCount()).toBe(0);
    });

    it('a real runBackup that finds a delete transaction open waits no longer than its bound, then fails and uploads nothing', async () => {
      await bulkEligible(20);
      limits(10, 100);
      let proceed: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (proceed = resolve));
      let inside: () => void = () => undefined;
      const entered = new Promise<void>((resolve) => (inside = resolve));
      insideBatches({
        afterDelete: async () => {
          inside();
          await gate;
        },
      });
      const run = service.run('apply');
      run.catch(() => undefined);
      await entered;
      const destination = new MemoryObjectStore('memory://offsite');
      const files = new MemoryObjectStore('memory://app-files');
      const started = Date.now();
      try {
        await expect(
          runBackup({
            database: new PostgresTools(URL(), undefined, FAST),
            sourceFiles: files,
            destination,
            prefix: 'worksync',
            createBucket: false,
            master: randomBytes(32),
            keyId: 'k1',
            verifyAfter: false,
            lockWaitMs: 1500,
            log: silentLogger,
          }),
        ).rejects.toBeInstanceOf(BackupLockError);
        expect(Date.now() - started).toBeLessThan(10_000);
        expect([...destination.objects.keys()]).toEqual([]);
      } finally {
        proceed();
      }
      await run;
    });
  });
});
