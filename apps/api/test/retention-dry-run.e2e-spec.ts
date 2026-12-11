import type { INestApplication } from '@nestjs/common';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { PrismaService } from '../src/prisma/prisma.service';
import { RetentionConfig } from '../src/retention/retention.config';
import {
  DAY_MS,
  cutoffFor,
  isOutboxRowPrunable,
  isRefreshFamilyPrunable,
} from '../src/retention/retention-policy';
import {
  RETENTION_AUDIT_ACTION,
  RetentionAuditError,
  RetentionService,
} from '../src/retention/retention.service';
import { createTestApp, resetDatabase } from './helpers';

const hasPgTools =
  spawnSync('pg_dump', ['--version']).status === 0 &&
  spawnSync('pg_restore', ['--version']).status === 0;

/** The environment the backup tool gives these programs (connectionEnv in apps/backup/src/postgres.ts). */
function toolEnv() {
  const u = new URL(process.env.DATABASE_URL!);
  return {
    PATH: process.env.PATH,
    PGHOST: u.hostname,
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: u.pathname.slice(1),
    PGCONNECT_TIMEOUT: '15',
  };
}

/**
 * Runs a REAL pg_dump or pg_restore (the backup tool's flags and environment, no application name)
 * and keeps its database session open by holding a lock the program has to wait for, calls `during`
 * while it is open, then lets it finish and requires exit code 0. Always cleans up (process, lock,
 * temporary files), also when `during` throws. pg_restore restores a data-only archive of an EMPTY
 * table, so it writes nothing.
 */
async function withHeldTool(
  prisma: PrismaService,
  kind: 'pg_dump' | 'pg_restore',
  during: () => Promise<void>,
): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), 'retention-e2e-'));
  const lock = new Client({ connectionString: process.env.DATABASE_URL });
  let child: ChildProcess | null = null;
  let connected = false;
  try {
    const archive = join(tmp, 'empty-table.dump');
    if (kind === 'pg_restore') {
      const made = spawnSync(
        'pg_dump',
        ['--format=custom', '--data-only', '-t', 'public.workflow_executions', '-f', archive],
        { env: toolEnv() },
      );
      if (made.status !== 0) throw new Error(`could not make the archive: ${made.stderr}`);
    }
    await lock.connect();
    connected = true;
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE "workflow_executions" IN ACCESS EXCLUSIVE MODE');
    const args =
      kind === 'pg_dump'
        ? ['--format=custom', '--no-owner', '--no-acl', '--lock-wait-timeout=60000']
        : [
            '--single-transaction',
            '--exit-on-error',
            '--no-owner',
            '--no-acl',
            '--data-only',
            `--dbname=${toolEnv().PGDATABASE}`,
            archive,
          ];
    child = spawn(kind, args, { env: toolEnv(), stdio: ['ignore', 'ignore', 'pipe'] });
    const exited = new Promise<number | null>((resolve) => child!.once('close', (c) => resolve(c)));
    const end = Date.now() + 15_000;
    for (;;) {
      const r = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = '${kind}'`,
      );
      if (r[0]!.n > 0) break;
      if (Date.now() > end) throw new Error(`no ${kind} session appeared`);
      await new Promise((res) => setTimeout(res, 50));
    }
    await during();
    await lock.query('ROLLBACK'); // the program can go on
    expect(await exited).toBe(0);
  } finally {
    child?.kill('SIGKILL');
    if (connected) {
      await lock.query('ROLLBACK').catch(() => undefined);
      await lock.end().catch(() => undefined);
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Data retention, step S1 (ADR-041), against a real PostgreSQL: the dry run counts exactly what the
 * rules say, deletes NOTHING, runs in a read-only transaction, records an audit entry with counts
 * only, fails closed when it cannot, uses the database's clock, and is not tenant-scoped.
 */
describe('Retention dry run (e2e, real PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let service: RetentionService;
  let config: RetentionConfig;
  let orgs: string[];
  let users: string[];
  let n = 0;

  /** A fixed "database now" for the boundary tests; rows are seeded relative to it. */
  const T = new Date('2026-12-08T12:00:00.000Z');
  const SECOND = 1000;
  const ago = (ms: number, from = T) => new Date(from.getTime() - ms);

  /* The service's only source of "now" is its databaseTime method; a boundary test needs "exactly 30
     days" to be exact, which a moving clock cannot give, so it pins that one method. */
  const pinDatabaseTime = (at: Date) =>
    jest
      .spyOn(service as unknown as { databaseTime: () => Promise<Date> }, 'databaseTime')
      .mockResolvedValue(at);

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    service = app.get(RetentionService);
    config = app.get(RetentionConfig);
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
        data: { email: `${name}-marker@example.test`, name: name, passwordHash: 'x' },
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
  });

  async function outbox(status: string, completedAt: Date | null) {
    n += 1;
    return prisma.outboxEvent.create({
      data: {
        organizationId: orgs[n % 2]!, // alternate between two tenants: the tenant must not matter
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

  async function token(familyId: string, userIdx: number, expiresAt: Date, revoked = false) {
    n += 1;
    return prisma.refreshToken.create({
      data: {
        userId: users[userIdx]!,
        familyId,
        tokenHash: `hash-marker-${n}-${randomUUID()}`,
        expiresAt,
        revokedAt: revoked ? ago(5 * DAY_MS) : null,
        ip: '203.0.113.9',
      },
    });
  }

  /** Everything the dry run must leave exactly as it was. */
  async function snapshot() {
    return {
      outbox: await prisma.outboxEvent.findMany({ orderBy: { id: 'asc' } }),
      tokens: await prisma.refreshToken.findMany({ orderBy: { id: 'asc' } }),
      users: await prisma.user.findMany({ orderBy: { id: 'asc' } }),
      orgs: await prisma.organization.findMany({ orderBy: { id: 'asc' } }),
    };
  }

  const retentionAudits = () =>
    prisma.auditLog.findMany({ where: { action: RETENTION_AUDIT_ACTION }, orderBy: { id: 'asc' } });

  describe('outbox rule: COMPLETED rows only, strictly older than 30 days', () => {
    it('counts exactly the rows the policy function selects, over every status and age', async () => {
      pinDatabaseTime(T);
      const statuses = ['PENDING', 'DISPATCHED', 'PROCESSING', 'COMPLETED', 'FAILED'];
      const ages = [
        30 * DAY_MS - SECOND,
        30 * DAY_MS, // exactly on the boundary
        30 * DAY_MS + SECOND,
        400 * DAY_MS,
      ];
      const seeded: { status: string; completedAt: Date | null }[] = [];
      for (const status of statuses) {
        for (const age of ages) {
          const completedAt = ago(age);
          await outbox(status, completedAt);
          seeded.push({ status, completedAt });
        }
        await outbox(status, null); // no completion time at all
        seeded.push({ status, completedAt: null });
      }
      const cutoff = cutoffFor(T, 30);
      const expected = seeded.filter((r) => isOutboxRowPrunable(r, cutoff)).length;

      const report = await service.run('dry-run');

      // Written out, not only computed: COMPLETED at 30d+1s and 400d are the two eligible ages.
      expect(expected).toBe(2);
      expect(report.outbox?.eligible).toBe(expected);
      expect(report.outbox?.wouldDelete).toBe(expected);
      expect(report.outbox?.cutoff).toBe('2026-11-08T12:00:00.000Z');
      expect(report.outbox?.completedWithoutTimestamp).toBe(1);
      expect(report.outbox?.byStatus).toEqual({
        PENDING: 5,
        DISPATCHED: 5,
        PROCESSING: 5,
        COMPLETED: 5,
        FAILED: 5,
      });
    });

    it.each([
      ['30 days minus one second', 30 * DAY_MS - SECOND, 0],
      ['exactly 30 days', 30 * DAY_MS, 0],
      ['30 days plus one second', 30 * DAY_MS + SECOND, 1],
    ])('a COMPLETED row %s old: %i eligible', async (_label, age, eligible) => {
      pinDatabaseTime(T);
      await outbox('COMPLETED', ago(age));
      expect((await service.run('dry-run')).outbox?.eligible).toBe(eligible);
    });

    it('a COMPLETED row with a null completedAt is never eligible and is reported', async () => {
      pinDatabaseTime(T);
      await outbox('COMPLETED', null);
      const report = await service.run('dry-run');
      expect(report.outbox?.eligible).toBe(0);
      expect(report.outbox?.completedWithoutTimestamp).toBe(1);
    });

    it('PENDING, DISPATCHED, PROCESSING and FAILED rows of any age are never eligible', async () => {
      pinDatabaseTime(T);
      for (const s of ['PENDING', 'DISPATCHED', 'PROCESSING', 'FAILED']) {
        await outbox(s, ago(3000 * DAY_MS));
        await outbox(s, null);
      }
      expect((await service.run('dry-run')).outbox?.eligible).toBe(0);
    });
  });

  describe('refresh-token rule: a family goes only when every token expired more than 30 days ago', () => {
    it('counts whole families, and keeps any family with a token on or inside the boundary', async () => {
      pinDatabaseTime(T);
      const families = {
        allOld: randomUUID(),
        oneJustInside: randomUUID(),
        oneOnBoundary: randomUUID(),
        oneLive: randomUUID(),
        single: randomUUID(),
        revokedLive: randomUUID(),
        revokedOld: randomUUID(),
      };
      await token(families.allOld, 0, ago(31 * DAY_MS), true);
      await token(families.allOld, 0, ago(35 * DAY_MS), true);
      await token(families.allOld, 0, ago(30 * DAY_MS + SECOND));
      await token(families.oneJustInside, 0, ago(60 * DAY_MS), true);
      await token(families.oneJustInside, 0, ago(30 * DAY_MS - SECOND));
      await token(families.oneOnBoundary, 1, ago(90 * DAY_MS), true);
      await token(families.oneOnBoundary, 1, ago(30 * DAY_MS));
      await token(families.oneLive, 1, ago(400 * DAY_MS), true);
      await token(families.oneLive, 1, new Date(T.getTime() + 14 * DAY_MS)); // the live session
      await token(families.single, 2, ago(31 * DAY_MS));
      await token(families.revokedLive, 2, new Date(T.getTime() + 5 * DAY_MS), true);
      await token(families.revokedOld, 2, ago(40 * DAY_MS), true);

      const report = await service.run('dry-run');

      expect(report.refreshTokens).toMatchObject({
        totalTokens: 12,
        totalFamilies: 7,
        eligibleFamilies: 3, // allOld, single, revokedOld
        eligibleTokens: 5, // 3 + 1 + 1 tokens
        selectedFamilies: 3,
        wouldDelete: 5,
        batches: 1,
        deferred: { families: 0, tokens: 0 },
        oversized: { families: 0, tokens: 0, largest: 0 },
      });
      expect(report.refreshTokens?.cutoff).toBe('2026-11-08T12:00:00.000Z');
    });

    it('agrees with the policy function for every family of a larger random mix', async () => {
      pinDatabaseTime(T);
      const cutoff = cutoffFor(T, 30);
      const offsets = [-400, -45, -31, -30.0001, -30, -29.9999, -1, 0, 3, 14].map(
        (d) => d * DAY_MS,
      );
      let expectedTokens = 0;
      let expectedFamilies = 0;
      let seed = 7;
      const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
      for (let f = 0; f < 40; f++) {
        const family = randomUUID();
        const size = 1 + Math.floor(rnd() * 4);
        const expiries: Date[] = [];
        for (let i = 0; i < size; i++) {
          const off = offsets[Math.floor(rnd() * offsets.length)]!;
          const expiresAt = new Date(T.getTime() + Math.round(off));
          expiries.push(expiresAt);
          await token(family, f % 3, expiresAt, rnd() > 0.5);
        }
        if (isRefreshFamilyPrunable(expiries, cutoff)) {
          expectedFamilies += 1;
          expectedTokens += size;
        }
      }
      const report = await service.run('dry-run');
      expect(report.refreshTokens?.eligibleFamilies).toBe(expectedFamilies);
      expect(report.refreshTokens?.eligibleTokens).toBe(expectedTokens);
      expect(expectedFamilies).toBeGreaterThan(0);
      expect(expectedFamilies).toBeLessThan(40);
    });
  });

  describe('the dry run cannot delete', () => {
    async function seedEverything() {
      for (const s of ['PENDING', 'DISPATCHED', 'PROCESSING', 'COMPLETED', 'FAILED']) {
        await outbox(s, ago(100 * DAY_MS));
        await outbox(s, ago(1 * DAY_MS));
      }
      const fam = randomUUID();
      await token(fam, 0, ago(100 * DAY_MS), true);
      await token(randomUUID(), 1, ago(1 * DAY_MS));
    }

    it('leaves every row of every table exactly as it was, even with eligible rows present', async () => {
      await seedEverything();
      const before = await snapshot();
      const report = await service.run('dry-run');
      expect(report.outbox?.eligible).toBe(1); // there IS something it could have deleted
      expect(report.refreshTokens?.eligibleFamilies).toBe(1);
      expect(report.deleted).toEqual({ outbox: 0, refreshTokens: 0 });
      expect(report.deletionEnabled).toBe(false);
      expect(await snapshot()).toEqual(before);
    });

    it('runs its counting in a read-only transaction: PostgreSQL itself refuses a write', async () => {
      await seedEverything();
      const before = await snapshot();
      // Whatever measures runs INSIDE the transaction the service opened. A delete there must fail.
      jest
        .spyOn(service as unknown as { measure: (tx: never) => Promise<unknown> }, 'measure')
        .mockImplementation(async (tx: never) => {
          await (tx as PrismaService).$executeRawUnsafe('DELETE FROM "outbox_events"');
          return {};
        });
      await expect(service.run('dry-run')).rejects.toThrow(/read-only transaction/);
      expect(await snapshot()).toEqual(before);
      for (const sql of [
        'DELETE FROM "refresh_tokens"',
        'UPDATE "outbox_events" SET "status" = \'PENDING\'',
        'TRUNCATE "outbox_events"',
      ]) {
        jest
          .spyOn(service as unknown as { measure: (tx: never) => Promise<unknown> }, 'measure')
          .mockImplementation(async (tx: never) => {
            await (tx as PrismaService).$executeRawUnsafe(sql);
            return {};
          });
        await expect(service.run('dry-run')).rejects.toThrow(/read-only transaction/);
      }
      expect(await snapshot()).toEqual(before);
    });

    it('refuses apply: nothing is read or deleted, and the request is recorded', async () => {
      await seedEverything();
      const before = await snapshot();
      const measure = jest.spyOn(
        service as unknown as { measure: () => Promise<unknown> },
        'measure',
      );
      const report = await service.run('apply');
      expect(measure).not.toHaveBeenCalled();
      expect(report).toMatchObject({
        mode: 'apply',
        outcome: 'refused',
        deletionEnabled: false,
        deleted: { outbox: 0, refreshTokens: 0 },
      });
      expect(await snapshot()).toEqual(before);
      const [entry] = await retentionAudits();
      expect(entry?.metadata).toMatchObject({ mode: 'apply', outcome: 'refused' });
    });

    it('does not delete in a dry run or a refused apply, even if the environment variable appears after start-up (the switch is read once)', async () => {
      await seedEverything();
      const before = await snapshot();
      process.env.RETENTION_DELETE_ENABLED = 'true';
      try {
        await service.run('dry-run');
        await service.run('apply');
      } finally {
        delete process.env.RETENTION_DELETE_ENABLED;
      }
      expect(await snapshot()).toEqual(before);
    });
  });

  describe('audit entry (counts and settings only, fail closed)', () => {
    it('records one retention.run entry per run, for both modes, without tenant or user', async () => {
      await outbox('COMPLETED', ago(40 * DAY_MS));
      const first = await service.run('dry-run');
      await service.run('apply');
      const entries = await retentionAudits();
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({
        id: first.auditLogId,
        action: 'retention.run',
        actorId: null,
        organizationId: null,
        targetType: 'retention',
        targetId: null,
        ip: null,
      });
      expect(entries[0]?.metadata).toMatchObject({
        mode: 'dry-run',
        outcome: 'completed',
        deletionEnabled: false,
        deleted: { outbox: 0, refreshTokens: 0 },
        limits: { batchSize: 1000, maxRowsPerRun: 10000 },
        outbox: { days: 30, eligible: 1, wouldDelete: 1, batches: 1 },
        refreshTokens: { graceDays: 30, eligibleTokens: 0 },
        coordination: { state: expect.stringMatching(/^(clear|busy|unknown)$/) },
      });
      expect(entries[1]?.metadata).toMatchObject({ mode: 'apply', outcome: 'refused' });
    });

    it('holds no id, address, e-mail, payload, key, hash or error text of any row', async () => {
      await outbox('COMPLETED', ago(40 * DAY_MS));
      await outbox('FAILED', ago(40 * DAY_MS));
      await token(randomUUID(), 0, ago(40 * DAY_MS));
      const report = await service.run('dry-run');
      const text = JSON.stringify((await retentionAudits())[0]) + JSON.stringify(report);
      const rows = await snapshot();
      const forbidden = [
        'PAYLOAD-MARKER',
        'ERROR-TEXT-MARKER',
        'dedupe-marker',
        'hash-marker',
        '203.0.113.9',
        'marker@example.test',
        ...orgs,
        ...users,
        ...rows.outbox.map((r) => r.id),
        ...rows.tokens.map((r) => r.id),
        ...rows.tokens.map((r) => r.familyId),
      ];
      for (const f of forbidden) expect(text).not.toContain(f);
    });

    it('fails closed: if the audit entry cannot be written the run throws and returns no report', async () => {
      await outbox('COMPLETED', ago(40 * DAY_MS));
      const before = await snapshot();
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "audit_logs" ADD CONSTRAINT "test_block_retention" CHECK ("action" <> 'retention.run')`,
      );
      try {
        await expect(service.run('dry-run')).rejects.toBeInstanceOf(RetentionAuditError);
        await expect(service.run('apply')).rejects.toBeInstanceOf(RetentionAuditError);
      } finally {
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "audit_logs" DROP CONSTRAINT "test_block_retention"`,
        );
      }
      expect(await retentionAudits()).toHaveLength(0);
      expect(await snapshot()).toEqual(before);
    });

    it('a run that fails while counting leaves a "failed" entry with the error class only', async () => {
      jest
        .spyOn(service as unknown as { measure: () => Promise<unknown> }, 'measure')
        .mockRejectedValue(new Error('secret detail row-123'));
      await expect(service.run('dry-run')).rejects.toThrow('secret detail row-123');
      const [entry] = await retentionAudits();
      expect(entry?.metadata).toMatchObject({
        mode: 'dry-run',
        outcome: 'failed',
        errorType: 'Error',
      });
      expect(JSON.stringify(entry)).not.toContain('row-123');
    });
  });

  describe('database time', () => {
    it('takes "now" from the database clock, not from the application clock', async () => {
      // 40-day-old and 20-day-old rows relative to the REAL time (the test host and database share it).
      const real = new Date();
      await outbox('COMPLETED', ago(40 * DAY_MS, real));
      await outbox('COMPLETED', ago(20 * DAY_MS, real));
      const before = (await prisma.$queryRaw<{ t: Date }[]>`SELECT clock_timestamp() AS "t"`)[0]!.t;
      // The application's clock is a year ahead: if it decided anything, both rows would look old.
      const skewed = jest.spyOn(Date, 'now').mockReturnValue(real.getTime() + 365 * DAY_MS);
      let report;
      try {
        report = await service.run('dry-run');
      } finally {
        skewed.mockRestore();
      }
      const after = (await prisma.$queryRaw<{ t: Date }[]>`SELECT clock_timestamp() AS "t"`)[0]!.t;
      expect(report.outbox?.eligible).toBe(1);
      const dbNow = new Date(report.databaseNow!).getTime();
      expect(dbNow).toBeGreaterThanOrEqual(before.getTime());
      expect(dbNow).toBeLessThanOrEqual(after.getTime());
      expect(new Date(report.outbox!.cutoff).getTime()).toBe(dbNow - 30 * DAY_MS);
    });
  });

  describe('tenant isolation', () => {
    it('is a system-wide count by status and age: the organization of a row never matters', async () => {
      pinDatabaseTime(T);
      for (let i = 0; i < 6; i++) await outbox('COMPLETED', ago(31 * DAY_MS)); // alternates org A / B
      const perOrg = await prisma.outboxEvent.groupBy({ by: ['organizationId'], _count: true });
      expect(perOrg).toHaveLength(2);
      const report = await service.run('dry-run');
      expect(report.outbox?.eligible).toBe(6);
      // The report names no organization and no user, and no API route exposes it.
      expect(JSON.stringify(report)).not.toMatch(/organization|userId/i);
    });

    it('deleting nothing also means deleting nothing of another tenant: both organizations stay whole', async () => {
      for (let i = 0; i < 4; i++) await outbox('COMPLETED', ago(90 * DAY_MS));
      const before = await snapshot();
      await service.run('dry-run');
      const after = await snapshot();
      expect(after.outbox.filter((r) => r.organizationId === orgs[0])).toEqual(
        before.outbox.filter((r) => r.organizationId === orgs[0]),
      );
      expect(after.outbox.filter((r) => r.organizationId === orgs[1])).toEqual(
        before.outbox.filter((r) => r.organizationId === orgs[1]),
      );
    });
  });

  describe('limits and plan', () => {
    it('reports the batch and run limits and plans within them, without deleting', async () => {
      pinDatabaseTime(T);
      const saved = { b: config.batchSize, m: config.maxRowsPerRun };
      config.batchSize = 2;
      config.maxRowsPerRun = 6;
      try {
        for (let i = 0; i < 8; i++) await outbox('COMPLETED', ago(31 * DAY_MS));
        for (let i = 0; i < 8; i++) await token(randomUUID(), i % 3, ago(31 * DAY_MS));
        const before = await snapshot();
        const report = await service.run('dry-run');
        expect(report.limits).toEqual({ batchSize: 2, maxRowsPerRun: 6 });
        expect(report.outbox).toMatchObject({ eligible: 8, wouldDelete: 3, batches: 2 });
        expect(report.refreshTokens).toMatchObject({
          eligibleTokens: 8,
          wouldDelete: 3,
          batches: 2,
        });
        expect(await snapshot()).toEqual(before);
      } finally {
        config.batchSize = saved.b;
        config.maxRowsPerRun = saved.m;
      }
    });
  });

  describe('the counting transaction (audit D3)', () => {
    it('is REPEATABLE READ and READ ONLY with a statement timeout, and really reads one snapshot', async () => {
      const original = (
        RetentionService.prototype as unknown as {
          measure: (tx: PrismaService, s: unknown) => Promise<unknown>;
        }
      ).measure;
      const seen: Record<string, string> = {};
      let countBefore = -1;
      let countAfter = -1;
      jest
        .spyOn(
          service as unknown as { measure: (tx: PrismaService, s: unknown) => Promise<unknown> },
          'measure',
        )
        .mockImplementation(async (tx: PrismaService, s: unknown) => {
          const show = async (what: string) =>
            Object.values(
              ((await tx.$queryRawUnsafe(`SHOW ${what}`)) as Record<string, string>[])[0]!,
            )[0]!;
          seen.isolation = await show('transaction_isolation');
          seen.readOnly = await show('transaction_read_only');
          seen.timeout = await show('statement_timeout');
          const count = async () =>
            (
              (await tx.$queryRawUnsafe('SELECT count(*)::int AS n FROM "outbox_events"')) as {
                n: number;
              }[]
            )[0]!.n;
          countBefore = await count();
          await outbox('PENDING', null); // committed by ANOTHER connection while this snapshot is open
          countAfter = await count();
          return original.call(service, tx, s);
        });
      await service.run('dry-run');
      expect(seen).toEqual({ isolation: 'repeatable read', readOnly: 'on', timeout: '30s' });
      expect(countAfter).toBe(countBefore); // a repeated read inside the run sees the same snapshot
      expect(await prisma.outboxEvent.count()).toBe(countBefore + 1); // the other connection did commit
    });
  });

  describe('refresh-token families are taken whole, oversized ones are skipped and reported (audit D2)', () => {
    const withLimits = async (batchSize: number, max: number, body: () => Promise<void>) => {
      const saved = { b: config.batchSize, m: config.maxRowsPerRun };
      config.batchSize = batchSize;
      config.maxRowsPerRun = max;
      try {
        await body();
      } finally {
        config.batchSize = saved.b;
        config.maxRowsPerRun = saved.m;
      }
    };
    /** A family of `size` tokens whose newest token expired `daysAgo` days ago (all older). */
    const family = async (size: number, daysAgo: number) => {
      const id = randomUUID();
      for (let i = 0; i < size; i++) await token(id, i % 3, ago((daysAgo + i) * DAY_MS), true);
      return id;
    };

    it('skips a family larger than the whole cap, defers one that does not fit, and carries on', async () => {
      pinDatabaseTime(T);
      await withLimits(2, 6, async () => {
        // newest expiry, oldest first: A (9 tokens) 60d, B (3) 50d, D (4) 45d, C (2) 40d, E (1) 35d
        await family(9, 60);
        await family(3, 50);
        await family(4, 45);
        await family(2, 40);
        await family(1, 35);
        const before = await snapshot();

        const f = (await service.run('dry-run')).refreshTokens!;

        expect(f).toMatchObject({
          eligibleFamilies: 5,
          eligibleTokens: 19,
          selectedFamilies: 3, // B (3), then C (2), then E (1)
          wouldDelete: 6, // exactly the cap, never more
          batches: 3, // B alone (larger than a batch), C, E: no family is split
          deferred: { families: 1, tokens: 4 }, // D did not fit the 3 left; the scan went on to C and E
          oversized: { families: 1, tokens: 9, largest: 9 }, // A can never fit
        });
        expect(await snapshot()).toEqual(before); // reporting only
      });
    });

    it('an outbox backlog keeps its half, so fewer families fit; the outbox takes the rest', async () => {
      pinDatabaseTime(T);
      await withLimits(2, 6, async () => {
        await family(9, 60);
        await family(3, 50);
        await family(4, 45);
        await family(2, 40);
        await family(1, 35);
        for (let i = 0; i < 20; i++) await outbox('COMPLETED', ago(40 * DAY_MS));

        const report = await service.run('dry-run');

        expect(report.refreshTokens).toMatchObject({
          selectedFamilies: 1, // only B fits the 3 the families may use
          wouldDelete: 3,
          deferred: { families: 3, tokens: 7 },
          oversized: { families: 1, tokens: 9, largest: 9 },
        });
        expect(report.outbox?.wouldDelete).toBe(3);
        expect(report.outbox!.wouldDelete + report.refreshTokens!.wouldDelete).toBeLessThanOrEqual(
          6,
        );
      });
    });

    it('a family exactly as large as the cap is taken; one token more is oversized', async () => {
      pinDatabaseTime(T);
      await withLimits(2, 6, async () => {
        await family(6, 60);
        expect((await service.run('dry-run')).refreshTokens).toMatchObject({
          selectedFamilies: 1,
          wouldDelete: 6,
          oversized: { families: 0 },
        });
        await family(7, 70);
        expect((await service.run('dry-run')).refreshTokens).toMatchObject({
          selectedFamilies: 1,
          wouldDelete: 6,
          oversized: { families: 1, tokens: 7, largest: 7 },
        });
      });
    });

    it('records the oversized and deferred counts (counts only) in the audit entry', async () => {
      pinDatabaseTime(T);
      await withLimits(2, 6, async () => {
        await family(9, 60);
        await family(3, 50);
        await service.run('dry-run');
      });
      const [entry] = await retentionAudits();
      expect(entry?.metadata).toMatchObject({
        refreshTokens: {
          selectedFamilies: 1,
          oversized: { families: 1, tokens: 9, largest: 9 },
          deferred: { families: 0, tokens: 0 },
        },
      });
    });
  });

  describe('coordination with backup and restore (detector)', () => {
    async function openSession(applicationName: string) {
      const client = new Client({
        connectionString: process.env.DATABASE_URL,
        application_name: applicationName,
      });
      await client.connect();
      return client;
    }

    it('reports clear when no backup or restore session is open', async () => {
      const report = await service.run('dry-run');
      expect(report.coordination).toEqual({
        state: 'clear',
        backupOrRestoreSessions: 0,
        unreadableSessions: 0,
      });
    });

    it.each(['pg_dump', 'pg_restore'])('reports busy while a %s session is open', async (name) => {
      const client = await openSession(name);
      try {
        const report = await service.run('dry-run');
        expect(report.coordination?.state).toBe('busy');
        expect(report.coordination?.backupOrRestoreSessions).toBe(1);
      } finally {
        await client.end();
      }
      expect((await service.run('dry-run')).coordination?.state).toBe('clear');
    });

    it('does not mistake other tools for a backup', async () => {
      const client = await openSession('psql');
      try {
        expect((await service.run('dry-run')).coordination?.state).toBe('clear');
      } finally {
        await client.end();
      }
    });
  });

  /* ---------------------------------------------------------------------------------------------
   * Audit D1: the detector must not lose sessions it cannot inspect. PostgreSQL shows a role that
   * lacks pg_read_all_stats the OTHER roles' sessions with application_name but without backend_type
   * and state; the old query filtered on backend_type and so reported "clear" while a pg_dump ran.
   * The tests below run the real service AS a temporary non-superuser role. The role (and every
   * grant it holds) is removed in afterAll even if a test fails, and a leftover of an earlier,
   * killed run is removed first.
   * ------------------------------------------------------------------------------------------- */
  describe('coordination detector as a role that cannot inspect other roles (e2e, temporary role)', () => {
    const ROLE = 'retention_e2e_probe';
    let probePrisma: PrismaService;
    let probe: RetentionService;
    const clients: Client[] = [];
    const url = (user?: string, password?: string) => {
      const u = new URL(process.env.DATABASE_URL!);
      if (user) u.username = user;
      if (password) u.password = password;
      return u.toString();
    };

    async function dropProbeRole() {
      const exists = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM pg_roles WHERE rolname = '${ROLE}'`,
      );
      if (exists[0]!.n === 0) return;
      await prisma.$executeRawUnsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${ROLE}'`,
      );
      await prisma.$executeRawUnsafe(`DROP OWNED BY ${ROLE}`); // every grant, also on the database
      await prisma.$executeRawUnsafe(`DROP ROLE ${ROLE}`);
    }

    beforeAll(async () => {
      await dropProbeRole(); // a leftover from an earlier run that was killed
      const password = randomBytes(12).toString('hex');
      await prisma.$executeRawUnsafe(
        `CREATE ROLE ${ROLE} LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD '${password}'`,
      );
      const db = (
        await prisma.$queryRawUnsafe<{ d: string }[]>('SELECT current_database() AS d')
      )[0]!.d;
      await prisma.$executeRawUnsafe(`GRANT CONNECT ON DATABASE "${db}" TO ${ROLE}`);
      await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
      await prisma.$executeRawUnsafe(
        `GRANT SELECT ON "outbox_events", "refresh_tokens" TO ${ROLE}`,
      );
      await prisma.$executeRawUnsafe(`GRANT SELECT, INSERT ON "audit_logs" TO ${ROLE}`);
      probePrisma = new PrismaService({
        get: () => url(ROLE, password),
      } as unknown as ConfigService<never, true>);
      await probePrisma.onModuleInit();
      probe = new RetentionService(probePrisma, config);
    });

    afterAll(async () => {
      try {
        for (const c of clients.splice(0)) await c.end().catch(() => undefined);
        await probePrisma?.$disconnect();
      } finally {
        await dropProbeRole();
      }
      const left = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM pg_roles WHERE rolname = '${ROLE}'`,
      );
      expect(left[0]!.n).toBe(0); // nothing of the temporary role is left behind
    });

    async function session(applicationName: string) {
      const c = new Client({
        connectionString: process.env.DATABASE_URL,
        application_name: applicationName,
      });
      await c.connect();
      clients.push(c);
      return c;
    }
    async function close(c: Client) {
      clients.splice(clients.indexOf(c), 1);
      await c.end();
    }

    it('is really not a superuser and cannot read other roles statistics', async () => {
      const me = await probePrisma.$queryRawUnsafe<{ rolsuper: boolean; stats: boolean }[]>(
        `SELECT r.rolsuper, pg_has_role(current_user, 'pg_read_all_stats', 'member') AS stats
         FROM pg_roles r WHERE r.rolname = current_user`,
      );
      expect(me[0]).toEqual({ rolsuper: false, stats: false });
    });

    it('sees a pg_dump session of ANOTHER role: busy (the old query said clear)', async () => {
      const dump = await session('pg_dump');
      try {
        const report = await probe.run('dry-run');
        expect(report.coordination?.state).toBe('busy');
        expect(report.coordination?.backupOrRestoreSessions).toBe(1);
      } finally {
        await close(dump);
      }
    });

    it('sees a pg_restore session of another role: busy', async () => {
      const restore = await session('pg_restore');
      try {
        expect((await probe.run('dry-run')).coordination?.state).toBe('busy');
      } finally {
        await close(restore);
      }
    });

    it('treats sessions it cannot inspect as UNKNOWN, never clear', async () => {
      const other = await session('psql'); // another role's session: no backend type, no state for us
      try {
        const report = await probe.run('dry-run');
        expect(report.coordination?.backupOrRestoreSessions).toBe(0);
        expect(report.coordination?.unreadableSessions).toBeGreaterThan(0);
        expect(report.coordination?.state).toBe('unknown');
      } finally {
        await close(other);
      }
    });

    it('treats another role session with a hidden application name as unknown too (not skipped)', async () => {
      // Whatever the name, a session of a real role the probe cannot inspect is counted.
      const other = await session('');
      try {
        expect((await probe.run('dry-run')).coordination?.state).not.toBe('clear');
      } finally {
        await close(other);
      }
    });

    (hasPgTools ? it : it.skip)(
      'sees a REAL pg_dump and a REAL pg_restore run by ANOTHER role: busy',
      async () => {
        await withHeldTool(prisma, 'pg_dump', async () => {
          expect((await probe.run('dry-run')).coordination?.state).toBe('busy');
        });
        await withHeldTool(prisma, 'pg_restore', async () => {
          expect((await probe.run('dry-run')).coordination?.state).toBe('busy');
        });
      },
    );

    it('with pg_read_all_stats it sees everything: clear when idle, busy during a dump', async () => {
      await prisma.$executeRawUnsafe(`GRANT pg_read_all_stats TO ${ROLE}`);
      try {
        expect((await probe.run('dry-run')).coordination).toEqual({
          state: 'clear',
          backupOrRestoreSessions: 0,
          unreadableSessions: 0,
        });
        const dump = await session('pg_dump');
        try {
          expect((await probe.run('dry-run')).coordination?.state).toBe('busy');
        } finally {
          await close(dump);
        }
      } finally {
        await prisma.$executeRawUnsafe(`REVOKE pg_read_all_stats FROM ${ROLE}`);
      }
    });

    it('writes its audit entry and deletes nothing as a role with only SELECT and INSERT', async () => {
      await outbox('COMPLETED', ago(90 * DAY_MS));
      const before = await snapshot();
      const report = await probe.run('dry-run');
      expect(report.outbox?.eligible).toBe(1);
      expect(await snapshot()).toEqual(before);
      expect((await retentionAudits()).map((a) => a.id)).toContain(report.auditLogId);
    });
  });

  /* ---------------------------------------------------------------------------------------------
   * Audit D1, "real" part: the REAL pg_dump and pg_restore programs, started the way the backup tool
   * starts them (apps/backup/src/postgres.ts: same flags, same environment, no application name), are
   * held open by a table lock and must be seen by the detector. Skipped (and said so) where the
   * PostgreSQL client programs are not installed.
   * ------------------------------------------------------------------------------------------- */
  (hasPgTools ? describe : describe.skip)(
    'coordination detector with REAL pg_dump and pg_restore processes',
    () => {
      it('a REAL pg_dump (the backup tool flags) is seen: busy, and the data is untouched', async () => {
        await outbox('COMPLETED', ago(90 * DAY_MS));
        const before = await snapshot();
        await withHeldTool(prisma, 'pg_dump', async () => {
          const report = await service.run('dry-run');
          expect(report.coordination?.state).toBe('busy');
          expect(report.coordination?.backupOrRestoreSessions).toBe(1);
          expect(report.outbox?.eligible).toBe(1); // it still counts; only apply would refuse
        });
        expect(await snapshot()).toEqual(before);
        expect((await service.run('dry-run')).coordination?.state).toBe('clear'); // gone with the dump
      });

      it('a REAL pg_restore (the backup tool flags) is seen: busy, and nothing is written', async () => {
        await withHeldTool(prisma, 'pg_restore', async () => {
          expect((await service.run('dry-run')).coordination).toMatchObject({
            state: 'busy',
            backupOrRestoreSessions: 1,
          });
        });
        expect(await prisma.workflowExecution.count()).toBe(0); // the archive held no rows
      });
    },
  );
});
