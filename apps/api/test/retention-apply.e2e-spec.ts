import type { INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { OutboxHandlerRegistry } from '../src/queue/outbox-handlers';
import { OutboxWorker } from '../src/queue/outbox-worker';
import {
  RetentionLimitError,
  pruneCompletedOutboxBatch,
  type Transactional,
} from '../src/retention/outbox-prune';
import { PrismaService } from '../src/prisma/prisma.service';
import { RetentionConfig } from '../src/retention/retention.config';
import { DAY_MS, cutoffFor, isOutboxRowPrunable } from '../src/retention/retention-policy';
import {
  RETENTION_AUDIT_ACTION,
  RETENTION_REASONS,
  RetentionAuditError,
  RetentionService,
} from '../src/retention/retention.service';
import { createTestApp, resetDatabase } from './helpers';

/**
 * Data retention, step S2 (ADR-041): completed outbox pruning against a REAL PostgreSQL.
 *
 * DESTRUCTIVE TESTS. They delete rows, so `beforeAll` refuses to run on any database but the disposable
 * test database that `test/setup-env.ts` selects (`worksync_test`, created and migrated by the test
 * setup and truncated between tests). Development data lives in another database and is never reached.
 */
describe('Retention apply: completed outbox pruning (e2e, real PostgreSQL, disposable database)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let service: RetentionService;
  let config: RetentionConfig;
  let orgs: string[];
  let users: string[];
  let n = 0;
  let clients: Client[] = [];
  const original = { batch: 0, cap: 0, deleteEnabled: false };

  /** A fixed "database now" for the boundary tests; rows are seeded relative to it. */
  const T = new Date('2026-12-08T12:00:00.000Z');
  const SECOND = 1000;
  const ago = (ms: number, from = T) => new Date(from.getTime() - ms);

  const pinDatabaseTime = (at: Date) =>
    jest
      .spyOn(service as unknown as { databaseTime: () => Promise<Date> }, 'databaseTime')
      .mockResolvedValue(at);

  /** Spies on the delete statement, calls through, and records every (cutoff, limit) and result. */
  function watchPrune() {
    const calls: { cutoff: Date; limit: number; removed: number }[] = [];
    const real = (
      service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> }
    ).pruneBatch.bind(service);
    jest
      .spyOn(
        service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> },
        'pruneBatch',
      )
      .mockImplementation(async (cutoff, limit) => {
        const removed = await real(cutoff, limit);
        calls.push({ cutoff, limit, removed });
        return removed;
      });
    return calls;
  }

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
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await resetDatabase(app);
    n = 0;
    users = [];
    orgs = [];
    for (const name of ['ann', 'bob', 'cid']) {
      const u = await prisma.user.create({
        data: { email: `${name}-marker@example.test`, name, passwordHash: 'x' },
      });
      users.push(u.id);
    }
    for (const [i, name] of ['Alpha', 'Beta'].entries()) {
      const o = await prisma.organization.create({
        data: {
          name,
          slug: `${name.toLowerCase()}-${randomUUID().slice(0, 8)}`,
          ownerId: users[i]!,
        },
      });
      orgs.push(o.id);
    }
    config.deleteEnabled = false;
    config.batchSize = original.batch;
    config.maxRowsPerRun = original.cap;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const c of clients) {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end().catch(() => undefined);
    }
    clients = [];
    config.deleteEnabled = original.deleteEnabled;
    config.batchSize = original.batch;
    config.maxRowsPerRun = original.cap;
  });

  const enable = () => {
    config.deleteEnabled = true;
  };
  const limits = (batchSize: number, maxRowsPerRun: number) => {
    config.batchSize = batchSize;
    config.maxRowsPerRun = maxRowsPerRun;
  };

  async function connect(applicationName?: string) {
    const c = new Client({
      connectionString: process.env.DATABASE_URL,
      ...(applicationName ? { application_name: applicationName } : {}),
    });
    await c.connect();
    clients.push(c);
    return c;
  }

  async function outbox(status: string, completedAt: Date | null, org = orgs[n % 2]!) {
    n += 1;
    return prisma.outboxEvent.create({
      data: {
        organizationId: org, // alternate between two tenants: the tenant must not matter
        type: 'test.retention',
        payload: { secret: 'PAYLOAD-MARKER' },
        dedupeKey: `dedupe-marker-${n}-${randomUUID()}`,
        status: status as never,
        completedAt,
        attempts: status === 'PENDING' ? 0 : 1,
        lastError: status === 'FAILED' ? 'ERROR-TEXT-MARKER' : null,
      },
    });
  }

  /** `count` COMPLETED rows completed 40 days ago, inserted by SQL (fast), in the first organization. */
  async function bulkEligible(count: number) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "outbox_events" ("id","organizationId","type","payload","dedupeKey","status","attempts","createdAt","completedAt")
       SELECT gen_random_uuid(), '${orgs[0]}'::uuid, 'test.retention', '{}'::jsonb, 'bulk-' || i, 'COMPLETED', 1,
              now() - interval '100 days', now() - interval '40 days' - i * interval '1 millisecond'
       FROM generate_series(1, ${count}) i`,
    );
  }

  async function token(familyId: string, userIdx: number, expiresAt: Date) {
    n += 1;
    return prisma.refreshToken.create({
      data: {
        userId: users[userIdx]!,
        familyId,
        tokenHash: `hash-marker-${n}-${randomUUID()}`,
        expiresAt,
        ip: '203.0.113.9',
      },
    });
  }

  const outboxIds = async () =>
    (await prisma.outboxEvent.findMany({ select: { id: true } })).map((r) => r.id).sort();
  const outboxCount = () => prisma.outboxEvent.count();
  const retentionAudits = () =>
    prisma.auditLog.findMany({ where: { action: RETENTION_AUDIT_ACTION }, orderBy: { id: 'asc' } });

  /** Everything outside the outbox, which apply must leave exactly as it was. */
  async function everythingElse() {
    return {
      tokens: await prisma.refreshToken.findMany({ orderBy: { id: 'asc' } }),
      users: await prisma.user.findMany({ orderBy: { id: 'asc' } }),
      orgs: await prisma.organization.findMany({ orderBy: { id: 'asc' } }),
      otherAudits: await prisma.auditLog.findMany({
        where: { action: { not: RETENTION_AUDIT_ACTION } },
        orderBy: { id: 'asc' },
      }),
    };
  }

  describe('the operator switch: off unless the environment says exactly true', () => {
    const configFrom = (value: string | undefined) =>
      new RetentionConfig({
        get: (key: string) =>
          ({
            RETENTION_OUTBOX_COMPLETED_DAYS: 30,
            RETENTION_REFRESH_GRACE_DAYS: 30,
            RETENTION_BATCH_SIZE: 1000,
            RETENTION_MAX_ROWS_PER_RUN: 10000,
            RETENTION_DELETE_ENABLED: value,
          })[key],
      } as unknown as ConfigService<never, true>);

    it('is off in the normal test configuration and when the setting is absent or false', () => {
      expect(original.deleteEnabled).toBe(false);
      expect(configFrom(undefined).deleteEnabled).toBe(false);
      expect(configFrom('false').deleteEnabled).toBe(false);
      expect(configFrom('TRUE').deleteEnabled).toBe(false);
      expect(configFrom('1').deleteEnabled).toBe(false);
    });

    it('is on only for the exact word true', () => {
      expect(configFrom('true').deleteEnabled).toBe(true);
    });

    it('is read once at start-up: changing the process environment later does not enable deletion', async () => {
      await outbox('COMPLETED', ago(100 * DAY_MS, new Date()));
      process.env.RETENTION_DELETE_ENABLED = 'true';
      try {
        const report = await service.run('apply');
        expect(report.outcome).toBe('refused');
      } finally {
        delete process.env.RETENTION_DELETE_ENABLED;
      }
      expect(await outboxCount()).toBe(1);
    });

    it('with the switch off, apply is refused and audited, reads nothing and deletes nothing', async () => {
      for (let i = 0; i < 5; i++) await outbox('COMPLETED', ago(100 * DAY_MS, new Date()));
      const ids = await outboxIds();
      const measure = jest.spyOn(
        service as unknown as { measure: () => Promise<unknown> },
        'measure',
      );
      const prune = watchPrune();
      const report = await service.run('apply');
      expect(measure).not.toHaveBeenCalled();
      expect(prune).toHaveLength(0);
      expect(report).toMatchObject({
        mode: 'apply',
        outcome: 'refused',
        reason: RETENTION_REASONS.switchOff,
        deletionEnabled: false,
        deleted: { outbox: 0, refreshTokens: 0 },
        batchesRun: 0,
      });
      expect(await outboxIds()).toEqual(ids);
      const audits = await retentionAudits();
      expect(audits).toHaveLength(1);
      expect(audits[0]?.metadata).toMatchObject({ mode: 'apply', outcome: 'refused' });
    });

    it('with the switch ON, a dry run still deletes nothing (only apply deletes)', async () => {
      enable();
      for (let i = 0; i < 5; i++) await outbox('COMPLETED', ago(100 * DAY_MS, new Date()));
      const ids = await outboxIds();
      const prune = watchPrune();
      const report = await service.run('dry-run');
      expect(report.deletionEnabled).toBe(true);
      expect(report.outbox?.eligible).toBe(5);
      expect(report.deleted).toEqual({ outbox: 0, refreshTokens: 0 });
      expect(prune).toHaveLength(0);
      expect(await outboxIds()).toEqual(ids);
    });
  });

  describe('which rows go: COMPLETED, strictly older than 30 days, nothing else', () => {
    beforeEach(() => enable());

    it('deletes exactly the rows the policy selects, over every status and age; all others are untouched', async () => {
      pinDatabaseTime(T);
      const statuses = ['PENDING', 'DISPATCHED', 'PROCESSING', 'COMPLETED', 'FAILED'];
      const ages = [30 * DAY_MS - SECOND, 30 * DAY_MS, 30 * DAY_MS + SECOND, 400 * DAY_MS];
      const seeded: { id: string; status: string; completedAt: Date | null }[] = [];
      for (const status of statuses) {
        for (const age of ages) {
          const completedAt = ago(age);
          seeded.push({ id: (await outbox(status, completedAt)).id, status, completedAt });
        }
        seeded.push({ id: (await outbox(status, null)).id, status, completedAt: null });
      }
      const before = await prisma.outboxEvent.findMany({ orderBy: { id: 'asc' } });
      const cutoff = cutoffFor(T, 30);
      const doomed = seeded.filter((r) => isOutboxRowPrunable(r, cutoff)).map((r) => r.id);
      // Written out, not only computed: COMPLETED at 30d+1s and at 400d are the only two.
      expect(doomed).toHaveLength(2);

      const report = await service.run('apply');

      expect(report.outcome).toBe('completed');
      expect(report.deleted).toEqual({ outbox: 2, refreshTokens: 0 });
      const remaining = await prisma.outboxEvent.findMany({ orderBy: { id: 'asc' } });
      expect(remaining.map((r) => r.id).sort()).toEqual(
        seeded
          .map((r) => r.id)
          .filter((id) => !doomed.includes(id))
          .sort(),
      );
      // The survivors are byte-identical: not updated, not touched.
      expect(remaining).toEqual(before.filter((r) => !doomed.includes(r.id)));
    });

    it.each([
      ['30 days plus 1 millisecond', 30 * DAY_MS + 1, true],
      ['exactly 30 days', 30 * DAY_MS, false],
      ['30 days minus 1 millisecond', 30 * DAY_MS - 1, false],
      ['30 days minus one second', 30 * DAY_MS - SECOND, false],
      ['30 days plus one second', 30 * DAY_MS + SECOND, true],
    ])('a COMPLETED row %s old: deleted = %s', async (_label, age, deleted) => {
      pinDatabaseTime(T);
      const row = await outbox('COMPLETED', ago(age));
      await service.run('apply');
      const found = await prisma.outboxEvent.findUnique({ where: { id: row.id } });
      if (deleted) expect(found).toBeNull();
      else expect(found).not.toBeNull();
    });

    it('never deletes PENDING, DISPATCHED, PROCESSING or FAILED, however old their completion time', async () => {
      for (const status of ['PENDING', 'DISPATCHED', 'PROCESSING', 'FAILED']) {
        await outbox(status, ago(1000 * DAY_MS, new Date())); // ancient, and carrying a completion time
        await outbox(status, null);
      }
      const before = await prisma.outboxEvent.findMany({ orderBy: { id: 'asc' } });
      const report = await service.run('apply');
      expect(report.outbox?.eligible).toBe(0);
      expect(report.deleted.outbox).toBe(0);
      expect(await prisma.outboxEvent.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    });

    it('never deletes a COMPLETED row that has no completion time', async () => {
      const row = await outbox('COMPLETED', null);
      await service.run('apply');
      expect(await prisma.outboxEvent.findUnique({ where: { id: row.id } })).not.toBeNull();
    });

    it('deletes nothing outside the outbox: refresh tokens (even a fully expired family), users, organizations, other audit entries', async () => {
      await outbox('COMPLETED', ago(100 * DAY_MS, new Date()));
      await token(randomUUID(), 0, ago(200 * DAY_MS, new Date())); // an eligible family exists
      await prisma.auditLog.create({
        data: {
          action: 'something.else',
          organizationId: orgs[0]!,
          actorId: users[0]!,
          targetType: 'x',
        },
      });
      const before = await everythingElse();
      const report = await service.run('apply');
      expect(report.deleted).toEqual({ outbox: 1, refreshTokens: 0 });
      expect(report.refreshTokens?.eligibleFamilies).toBe(1); // it was eligible, and S2 does not touch it
      expect(await everythingElse()).toEqual(before);
    });
  });

  describe('limits: batches of at most 1,000 and at most 10,000 rows per run', () => {
    beforeEach(() => enable());

    it('takes batches of the configured size and stops at the run cap, leaving the rest for the next run', async () => {
      limits(3, 10);
      for (let i = 0; i < 25; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const calls = watchPrune();

      const first = await service.run('apply');
      expect(calls.map((c) => c.limit)).toEqual([3, 3, 3, 1]); // the last batch shrinks to the cap
      expect(calls.map((c) => c.removed)).toEqual([3, 3, 3, 1]);
      expect(first.deleted.outbox).toBe(10);
      expect(first.batchesRun).toBe(4);
      expect(first.outcome).toBe('completed');
      expect(await outboxCount()).toBe(15);

      calls.length = 0;
      const second = await service.run('apply');
      expect(second.deleted.outbox).toBe(10);
      expect(await outboxCount()).toBe(5);

      calls.length = 0;
      const third = await service.run('apply');
      expect(third.deleted.outbox).toBe(5);
      expect(calls.map((c) => c.limit)).toEqual([3, 2]);
      expect(await outboxCount()).toBe(0);
    });

    it('with fewer eligible rows than the cap, deletes them all and no more', async () => {
      limits(3, 10);
      for (let i = 0; i < 7; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const keep = await outbox('COMPLETED', ago(5 * DAY_MS, new Date()));
      const report = await service.run('apply');
      expect(report.deleted.outbox).toBe(7);
      expect(report.batchesRun).toBe(3);
      expect(await outboxIds()).toEqual([keep.id]);
    });

    it('the real defaults: 10,050 eligible rows -> exactly 10,000 deleted in 10 batches of 1,000, then the last 50', async () => {
      expect({ batch: config.batchSize, cap: config.maxRowsPerRun }).toEqual({
        batch: 1000,
        cap: 10000,
      });
      await bulkEligible(10_050);
      const calls = watchPrune();

      const first = await service.run('apply');
      expect(first.deleted.outbox).toBe(10_000);
      expect(first.batchesRun).toBe(10);
      expect(calls.map((c) => c.limit)).toEqual(Array(10).fill(1000));
      expect(Math.max(...calls.map((c) => c.removed))).toBeLessThanOrEqual(1000);
      expect(calls.reduce((a, c) => a + c.removed, 0)).toBe(10_000);
      expect(await outboxCount()).toBe(50);

      calls.length = 0;
      const second = await service.run('apply');
      expect(second.deleted.outbox).toBe(50);
      expect(calls.map((c) => c.limit)).toEqual([50]); // only 50 are eligible, so the statement may take 50
      expect(await outboxCount()).toBe(0);
    }, 120_000);

    it('one statement never removes more than its limit', async () => {
      for (let i = 0; i < 12; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const cutoff = new Date(Date.now() - 30 * DAY_MS);
      expect(await pruneCompletedOutboxBatch(prisma, cutoff, 5)).toBe(5);
      expect(await outboxCount()).toBe(7);
      expect(await pruneCompletedOutboxBatch(prisma, cutoff, 1000)).toBe(7);
      expect(await pruneCompletedOutboxBatch(prisma, cutoff, 1000)).toBe(0);
      await expect(pruneCompletedOutboxBatch(prisma, cutoff, 0)).rejects.toThrow(RangeError);
    });

    it('a statement that removes more than its limit is rolled back and fails (the cap never depends on the query planner alone)', async () => {
      // The first e2e run of this step found a plan where LIMIT was ignored (evidence: limit-defect/).
      // Here a statement WITHOUT any limit is substituted on purpose: the check must undo it.
      for (let i = 0; i < 12; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const unlimited = {
        $transaction: <T>(
          fn: (tx: never) => Promise<T>,
          options?: { timeout?: number },
        ): Promise<T> =>
          prisma.$transaction(
            (tx) =>
              fn(
                new Proxy(tx, {
                  get: (target, prop) =>
                    prop === '$executeRaw'
                      ? () =>
                          target.$executeRawUnsafe(
                            `DELETE FROM "outbox_events" WHERE "status" = 'COMPLETED'`,
                          )
                      : (target as never as Record<string | symbol, unknown>)[prop] instanceof
                          Function
                        ? (
                            (target as never as Record<string | symbol, () => unknown>)[
                              prop
                            ] as () => unknown
                          ).bind(target)
                        : (target as never as Record<string | symbol, unknown>)[prop],
                }) as never,
              ),
            options,
          ),
      };
      const cutoff = new Date(Date.now() - 30 * DAY_MS);
      const error = await pruneCompletedOutboxBatch(unlimited as never, cutoff, 5).catch((e) => e);
      expect(error).toBeInstanceOf(RetentionLimitError);
      expect(error).toMatchObject({ limit: 5, removed: 12 });
      expect(await outboxCount()).toBe(12); // the transaction was rolled back: nothing was deleted
    });

    it('with the planner forced to the plan that exposed the defect (nested loops), a statement still removes exactly its limit', async () => {
      // On a table without statistics PostgreSQL chose this plan by itself and the first draft of the
      // statement ignored its LIMIT (limit-defect/). Whether the planner picks it depends on statistics
      // and so on history; here it is forced, so the test does not depend on either.
      for (let i = 0; i < 12; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const nestedLoopsOnly = {
        $transaction: <T>(
          fn: (tx: Parameters<Parameters<Transactional['$transaction']>[0]>[0]) => Promise<T>,
          options?: { timeout?: number },
        ): Promise<T> =>
          prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe('SET LOCAL enable_hashjoin = off');
            await tx.$executeRawUnsafe('SET LOCAL enable_mergejoin = off');
            return fn(tx);
          }, options),
      };
      const cutoff = new Date(Date.now() - 30 * DAY_MS);
      expect(await pruneCompletedOutboxBatch(nestedLoopsOnly, cutoff, 5)).toBe(5);
      expect(await outboxCount()).toBe(7);
      expect(await pruneCompletedOutboxBatch(nestedLoopsOnly, cutoff, 100)).toBe(7);
      expect(await outboxCount()).toBe(0);
    });

    it('a run whose statement breaches its limit fails, and the entry names the error class only', async () => {
      limits(2, 10);
      for (let i = 0; i < 6; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      jest
        .spyOn(service as unknown as { pruneBatch: () => Promise<number> }, 'pruneBatch')
        .mockRejectedValue(new RetentionLimitError(2, 6));
      await expect(service.run('apply')).rejects.toBeInstanceOf(RetentionLimitError);
      expect(await outboxCount()).toBe(6);
      const audits = await retentionAudits();
      expect(audits[1]?.metadata).toMatchObject({
        outcome: 'failed',
        errorType: 'RetentionLimitError',
        deleted: { outbox: 0, refreshTokens: 0 },
      });
    });

    it('the cap is shared with refresh tokens: a family that fits takes its share, the outbox gets the rest (tokens themselves stay)', async () => {
      limits(2, 10);
      for (let i = 0; i < 20; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const family = randomUUID();
      for (let i = 0; i < 4; i++) await token(family, 0, ago(100 * DAY_MS, new Date()));
      const report = await service.run('apply');
      // The plan reserves 4 of the 10 rows for the family, so the outbox may take 6. Deleting tokens is S3.
      expect(report.refreshTokens?.wouldDelete).toBe(4);
      expect(report.outbox?.wouldDelete).toBe(6);
      expect(report.deleted).toEqual({ outbox: 6, refreshTokens: 0 });
      expect(await outboxCount()).toBe(14);
      expect(await prisma.refreshToken.count()).toBe(4);
    });

    it('rows that are not eligible, sitting among the eligible ones, do not use up a batch (the selection filters, not only the delete)', async () => {
      limits(5, 10);
      // Seeded FIRST, so a selection that missed a condition would pick these before the eligible rows.
      for (let i = 0; i < 30; i++) await outbox('PENDING', ago(1000 * DAY_MS, new Date())); // old, not COMPLETED
      for (let i = 0; i < 30; i++) await outbox('COMPLETED', ago(5 * DAY_MS, new Date())); // COMPLETED, recent
      for (let i = 0; i < 10; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date())); // the eligible ones
      const report = await service.run('apply');
      expect(report.deleted.outbox).toBe(10);
      expect(report.batchesRun).toBe(2);
      expect(await prisma.outboxEvent.count({ where: { status: 'PENDING' } })).toBe(30);
      expect(await prisma.outboxEvent.count({ where: { status: 'COMPLETED' } })).toBe(30);
    });

    it('a second run right after the first finds nothing and deletes nothing', async () => {
      for (let i = 0; i < 4; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const calls = watchPrune();
      await service.run('apply');
      calls.length = 0;
      const again = await service.run('apply');
      expect(again.deleted.outbox).toBe(0);
      expect(again.outcome).toBe('completed');
      expect(calls).toHaveLength(0);
    });
  });

  describe('audit: counts only, a "started" entry before the first delete, fail closed', () => {
    beforeEach(() => enable());

    it('writes "started" BEFORE the first delete and the final entry after the last', async () => {
      limits(2, 10);
      for (let i = 0; i < 5; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const seenAtFirstDelete: { outcome?: unknown }[][] = [];
      const real = (
        service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> }
      ).pruneBatch.bind(service);
      jest
        .spyOn(
          service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> },
          'pruneBatch',
        )
        .mockImplementation(async (cutoff, limit) => {
          seenAtFirstDelete.push(
            (await retentionAudits()).map((a) => a.metadata as { outcome?: unknown }),
          );
          return real(cutoff, limit);
        });

      const report = await service.run('apply');

      // At the moment the first delete began, the "started" entry was already stored, and only it.
      expect(seenAtFirstDelete[0]).toEqual([expect.objectContaining({ outcome: 'started' })]);
      const audits = await retentionAudits();
      expect(audits.map((a) => (a.metadata as { outcome: string }).outcome)).toEqual([
        'started',
        'completed',
      ]);
      expect(audits[1]?.metadata).toMatchObject({
        mode: 'apply',
        deletionEnabled: true,
        deleted: { outbox: 5, refreshTokens: 0 },
        batchesRun: 3,
        limits: { batchSize: 2, maxRowsPerRun: 10 },
      });
      expect(report.auditLogId).toBe(audits[1]?.id);
    });

    it('holds counts and settings only: no id, address, e-mail, payload, key, hash or error text of any row', async () => {
      const rows = [
        await outbox('COMPLETED', ago(40 * DAY_MS, new Date())),
        await outbox('FAILED', ago(40 * DAY_MS, new Date())),
        await outbox('PENDING', null),
      ];
      await token(randomUUID(), 0, ago(100 * DAY_MS, new Date()));
      await service.run('apply');
      const audits = await retentionAudits();
      expect(audits).toHaveLength(2);
      for (const entry of audits) {
        expect(entry.organizationId).toBeNull();
        expect(entry.actorId).toBeNull();
        expect(entry.targetType).toBe('retention');
        const text = JSON.stringify(entry);
        for (const secret of [
          'PAYLOAD-MARKER',
          'ERROR-TEXT-MARKER',
          'dedupe-marker',
          'hash-marker',
          'marker@example.test',
          '203.0.113.9',
          'test.retention',
          ...rows.map((r) => r.id),
          ...orgs,
          ...users,
        ]) {
          expect(text).not.toContain(secret);
        }
        // No identifier of any kind in the metadata (the entry's own id is not part of it).
        expect(JSON.stringify(entry.metadata)).not.toMatch(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
        );
      }
    });

    it('fails closed BEFORE deletion: if the started entry cannot be written, nothing is deleted', async () => {
      for (let i = 0; i < 5; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const ids = await outboxIds();
      const calls = watchPrune();
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "audit_logs" ADD CONSTRAINT "test_block_retention" CHECK ("action" <> 'retention.run')`,
      );
      try {
        await expect(service.run('apply')).rejects.toBeInstanceOf(RetentionAuditError);
      } finally {
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "audit_logs" DROP CONSTRAINT "test_block_retention"`,
        );
      }
      expect(calls).toHaveLength(0); // the delete statement was never even attempted
      expect(await outboxIds()).toEqual(ids);
      expect(await retentionAudits()).toHaveLength(0);
    });

    it('if only the FINAL entry fails, the run reports an error and logs the counts (the rows are gone, the trace says so)', async () => {
      for (let i = 0; i < 5; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "audit_logs" ADD CONSTRAINT "test_block_final" CHECK ("action" <> 'retention.run' OR "metadata"->>'outcome' = 'started')`,
      );
      try {
        await expect(service.run('apply')).rejects.toBeInstanceOf(RetentionAuditError);
      } finally {
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "audit_logs" DROP CONSTRAINT "test_block_final"`,
        );
      }
      const audits = await retentionAudits();
      expect(audits.map((a) => (a.metadata as { outcome: string }).outcome)).toEqual(['started']);
      expect(await outboxCount()).toBe(0);
      const logged = errors.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('deleted 5 outbox rows in 1 batches');
    });

    it('a delete that fails part-way leaves a "failed" entry with the counts so far and the error class only', async () => {
      limits(2, 10);
      for (let i = 0; i < 8; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const real = (
        service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> }
      ).pruneBatch.bind(service);
      let calls = 0;
      jest
        .spyOn(
          service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> },
          'pruneBatch',
        )
        .mockImplementation(async (cutoff, limit) => {
          calls += 1;
          if (calls === 3) throw new Error('secret detail row-123');
          return real(cutoff, limit);
        });
      await expect(service.run('apply')).rejects.toThrow('secret detail row-123');
      expect(await outboxCount()).toBe(4); // two batches were committed, the third never ran
      const audits = await retentionAudits();
      expect(audits.map((a) => (a.metadata as { outcome: string }).outcome)).toEqual([
        'started',
        'failed',
      ]);
      expect(audits[1]?.metadata).toMatchObject({
        mode: 'apply',
        outcome: 'failed',
        errorType: 'Error',
        deleted: { outbox: 4, refreshTokens: 0 },
        batchesRun: 2,
      });
      expect(JSON.stringify(audits)).not.toContain('row-123');
    });

    it('a failure while reading the plan deletes nothing and is recorded', async () => {
      await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      jest
        .spyOn(service as unknown as { measure: () => Promise<unknown> }, 'measure')
        .mockRejectedValue(new Error('boom'));
      const calls = watchPrune();
      await expect(service.run('apply')).rejects.toThrow('boom');
      expect(calls).toHaveLength(0);
      expect(await outboxCount()).toBe(1);
      const [entry] = await retentionAudits();
      expect(entry?.metadata).toMatchObject({
        mode: 'apply',
        outcome: 'failed',
        errorType: 'Error',
      });
    });

    it('with nothing to delete there is no "started" entry (no delete is announced) and one final entry', async () => {
      await outbox('COMPLETED', ago(5 * DAY_MS, new Date()));
      const calls = watchPrune();
      const report = await service.run('apply');
      expect(report.deleted.outbox).toBe(0);
      expect(calls).toHaveLength(0);
      const audits = await retentionAudits();
      expect(audits.map((a) => (a.metadata as { outcome: string }).outcome)).toEqual(['completed']);
    });
  });

  describe('database time and the cutoff', () => {
    beforeEach(() => enable());

    it('decides by the database clock, not the application clock', async () => {
      const real = new Date();
      const old = await outbox('COMPLETED', ago(40 * DAY_MS, real));
      const recent = await outbox('COMPLETED', ago(20 * DAY_MS, real));
      // A year ahead: if the application clock decided, the 20-day-old row would go as well.
      const ahead = jest.spyOn(Date, 'now').mockReturnValue(real.getTime() + 365 * DAY_MS);
      try {
        await service.run('apply');
      } finally {
        ahead.mockRestore();
      }
      expect(await prisma.outboxEvent.findUnique({ where: { id: old.id } })).toBeNull();
      expect(await prisma.outboxEvent.findUnique({ where: { id: recent.id } })).not.toBeNull();

      // A year behind: if it decided, the 40-day-old row would stay.
      const old2 = await outbox('COMPLETED', ago(40 * DAY_MS, real));
      const behind = jest.spyOn(Date, 'now').mockReturnValue(real.getTime() - 365 * DAY_MS);
      try {
        await service.run('apply');
      } finally {
        behind.mockRestore();
      }
      expect(await prisma.outboxEvent.findUnique({ where: { id: old2.id } })).toBeNull();
    });

    it('hands every delete the one cutoff the report names (database now minus 30 days)', async () => {
      for (let i = 0; i < 5; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      limits(2, 10);
      const calls = watchPrune();
      const report = await service.run('apply');
      expect(calls.length).toBeGreaterThan(1);
      for (const c of calls) expect(c.cutoff.toISOString()).toBe(report.outbox?.cutoff);
      expect(new Date(report.outbox!.cutoff).getTime()).toBe(
        new Date(report.databaseNow!).getTime() - 30 * DAY_MS,
      );
    });
  });

  describe('tenant isolation: status and age decide, never the organization', () => {
    beforeEach(() => enable());

    it('prunes eligible rows of every organization, keeps the rest of every organization, touches no tenant data', async () => {
      const keep: string[] = [];
      const doomed: string[] = [];
      for (const org of orgs) {
        doomed.push((await outbox('COMPLETED', ago(60 * DAY_MS, new Date()), org)).id);
        doomed.push((await outbox('COMPLETED', ago(31 * DAY_MS, new Date()), org)).id);
        keep.push((await outbox('COMPLETED', ago(29 * DAY_MS, new Date()), org)).id);
        keep.push((await outbox('FAILED', ago(90 * DAY_MS, new Date()), org)).id);
        keep.push((await outbox('PENDING', null, org)).id);
      }
      const before = await everythingElse();
      const report = await service.run('apply');
      expect(report.deleted.outbox).toBe(4);
      expect(await outboxIds()).toEqual([...keep].sort());
      expect(await everythingElse()).toEqual(before);
      // Both organizations still have their own rows.
      for (const org of orgs) {
        expect(await prisma.outboxEvent.count({ where: { organizationId: org } })).toBe(3);
      }
      // The report and the audit entry carry no per-organization figure.
      const text = JSON.stringify([report, await retentionAudits()]);
      for (const org of orgs) expect(text).not.toContain(org);
    });
  });

  describe('coordination: no deletion while a backup or restore may be running', () => {
    beforeEach(() => enable());

    it.each(['pg_dump', 'pg_restore'])(
      'is skipped, audited and deletes nothing while a %s session is open',
      async (name) => {
        for (let i = 0; i < 4; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
        const ids = await outboxIds();
        await connect(name);
        const calls = watchPrune();
        const report = await service.run('apply');
        expect(report).toMatchObject({
          outcome: 'skipped',
          reason: RETENTION_REASONS.notReady,
          deleted: { outbox: 0, refreshTokens: 0 },
          batchesRun: 0,
        });
        expect(report.coordination?.state).toBe('busy');
        expect(calls).toHaveLength(0);
        expect(await outboxIds()).toEqual(ids);
        const audits = await retentionAudits();
        expect(audits.map((a) => (a.metadata as { outcome: string }).outcome)).toEqual(['skipped']);
      },
    );

    it('is skipped when the state is unknown (a session it cannot inspect), never treated as clear', async () => {
      await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      jest
        .spyOn(service as unknown as { readActivity: () => Promise<unknown> }, 'readActivity')
        .mockResolvedValue({ tools: 0, unreadable: 1 });
      const report = await service.run('apply');
      expect(report.outcome).toBe('skipped');
      expect(report.coordination?.state).toBe('unknown');
      expect(await outboxCount()).toBe(1);
    });

    it('checks again between batches and stops the moment a pg_dump session appears', async () => {
      limits(2, 6);
      for (let i = 0; i < 6; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const real = (
        service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> }
      ).pruneBatch.bind(service);
      let opened = false;
      jest
        .spyOn(
          service as unknown as { pruneBatch: (c: Date, l: number) => Promise<number> },
          'pruneBatch',
        )
        .mockImplementation(async (cutoff, limit) => {
          const removed = await real(cutoff, limit);
          if (!opened) {
            opened = true;
            await connect('pg_dump'); // a backup starts after the first batch
          }
          return removed;
        });
      const report = await service.run('apply');
      expect(report).toMatchObject({
        outcome: 'stopped',
        reason: RETENTION_REASONS.stopped,
        deleted: { outbox: 2, refreshTokens: 0 },
        batchesRun: 1,
      });
      expect(await outboxCount()).toBe(4);
      const audits = await retentionAudits();
      expect(audits.map((a) => (a.metadata as { outcome: string }).outcome)).toEqual([
        'started',
        'stopped',
      ]);
    });

    it('stops between batches on "unknown" as well', async () => {
      limits(2, 6);
      for (let i = 0; i < 6; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      jest
        .spyOn(service as unknown as { coordinationNow: () => Promise<string> }, 'coordinationNow')
        .mockResolvedValue('unknown');
      const report = await service.run('apply');
      expect(report.outcome).toBe('stopped');
      expect(report.deleted.outbox).toBe(2);
      expect(await outboxCount()).toBe(4);
    });

    it('a failing detector read stops the run with an error (fail closed), keeping what was already deleted', async () => {
      limits(2, 6);
      for (let i = 0; i < 6; i++) await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      jest
        .spyOn(service as unknown as { coordinationNow: () => Promise<string> }, 'coordinationNow')
        .mockRejectedValue(new Error('detector down'));
      await expect(service.run('apply')).rejects.toThrow('detector down');
      expect(await outboxCount()).toBe(4);
      const audits = await retentionAudits();
      expect((audits.at(-1)?.metadata as { outcome: string }).outcome).toBe('failed');
    });
  });

  describe('outbox fencing and delivery semantics are not disturbed (ADR-040)', () => {
    beforeEach(() => enable());

    it('a row another transaction holds is skipped, not waited for; the next run takes it', async () => {
      const rows = [];
      for (let i = 0; i < 5; i++)
        rows.push(await outbox('COMPLETED', ago(40 * DAY_MS, new Date())));
      const locker = await connect();
      await locker.query('BEGIN');
      await locker.query('SELECT "id" FROM "outbox_events" WHERE "id" = $1 FOR UPDATE', [
        rows[0]!.id,
      ]);

      const started = Date.now();
      const report = await service.run('apply'); // must not wait for the lock (lock_timeout is 5 s)
      expect(Date.now() - started).toBeLessThan(4000);
      expect(report.deleted.outbox).toBe(4);
      expect(await outboxIds()).toEqual([rows[0]!.id]);

      await locker.query('COMMIT');
      const next = await service.run('apply');
      expect(next.deleted.outbox).toBe(1);
      expect(await outboxCount()).toBe(0);
    });

    it('a row a worker is processing, or has just handed back, is never deleted (status decides, whatever its timestamps)', async () => {
      const processing = await outbox('PROCESSING', ago(100 * DAY_MS, new Date()));
      const dispatched = await outbox('DISPATCHED', ago(100 * DAY_MS, new Date()));
      await prisma.outboxEvent.update({
        where: { id: processing.id },
        data: { lockedBy: 'worker-1', leaseUntil: new Date(Date.now() - DAY_MS) }, // even an expired lease
      });
      await service.run('apply');
      expect(await outboxIds()).toEqual([processing.id, dispatched.id].sort());
    });

    describe('a late duplicate job for a row', () => {
      let worker: OutboxWorker;
      let ran: string[];
      const job = (outboxId: string) =>
        ({ data: { outboxId }, attemptsMade: 0, opts: { attempts: 3 } }) as never;
      const process_ = (outboxId: string) =>
        (worker as unknown as { process: (j: never) => Promise<void> }).process(job(outboxId));

      beforeAll(() => {
        worker = app.get(OutboxWorker);
        ran = [];
        app.get(OutboxHandlerRegistry).register('test.retention', async (m) => {
          ran.push(m.id);
        });
      });
      beforeEach(() => {
        ran.length = 0;
      });

      it('that was pruned ends as an unrecoverable "no longer exists": nothing runs, nothing is retried', async () => {
        const row = await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
        await service.run('apply');
        expect(await prisma.outboxEvent.findUnique({ where: { id: row.id } })).toBeNull();
        await expect(process_(row.id)).rejects.toMatchObject({
          name: 'UnrecoverableError',
          message: 'Outbox message no longer exists',
        });
        expect(ran).toEqual([]);
      });

      it('that is COMPLETED but not yet old enough is simply not run again', async () => {
        const row = await outbox('COMPLETED', ago(5 * DAY_MS, new Date()));
        await service.run('apply');
        await expect(process_(row.id)).resolves.toBeUndefined();
        expect(ran).toEqual([]);
        expect(await prisma.outboxEvent.findUnique({ where: { id: row.id } })).toMatchObject({
          status: 'COMPLETED',
          attempts: 1,
        });
      });
    });

    it('frees the dedupe key of a pruned row and keeps the keys of every other row unique', async () => {
      const old = await outbox('COMPLETED', ago(40 * DAY_MS, new Date()));
      const key = old.dedupeKey!;
      const kept = await outbox('COMPLETED', ago(5 * DAY_MS, new Date()));
      await expect(
        prisma.outboxEvent.create({
          data: { organizationId: orgs[0]!, type: 'test.retention', payload: {}, dedupeKey: key },
        }),
      ).rejects.toThrow(); // still unique while the row exists
      await service.run('apply');
      const again = await prisma.outboxEvent.create({
        data: { organizationId: orgs[0]!, type: 'test.retention', payload: {}, dedupeKey: key },
      });
      expect(again.id).not.toBe(old.id);
      await expect(
        prisma.outboxEvent.create({
          data: {
            organizationId: orgs[0]!,
            type: 'test.retention',
            payload: {},
            dedupeKey: kept.dedupeKey!,
          },
        }),
      ).rejects.toThrow();
    });
  });

  describe('indexes (query-plan decision, docs/backup-drills/2026-12-08-m3-s2/)', () => {
    it('S2 adds no index: the outbox keeps exactly its three existing ones', async () => {
      const rows = await prisma.$queryRaw<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'outbox_events' ORDER BY 1`;
      expect(rows.map((r) => r.indexname)).toEqual([
        'outbox_events_dedupeKey_key',
        'outbox_events_pkey',
        'outbox_events_status_createdAt_idx',
      ]);
    });
  });
});
