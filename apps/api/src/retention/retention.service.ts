import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@worksync/database';
import { PrismaService } from '../prisma/prisma.service';
import { pruneCompletedOutboxBatch } from './outbox-prune';
import { RetentionConfig } from './retention.config';
import {
  cutoffFor,
  evaluateCoordination,
  nextBatchLimit,
  planRun,
  type CoordinationState,
  type RetentionMode,
  type RetentionSettings,
  type FamilyPlan,
  type TablePlan,
} from './retention-policy';

/** The one row a query is expected to return (a COUNT/aggregate without GROUP BY always returns one). */
function one<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('Retention query returned no row');
  return row;
}

export const RETENTION_AUDIT_ACTION = 'retention.run';

/** The run's audit entry could not be written, so the run is reported as failed (fail closed). */
export class RetentionAuditError extends Error {
  constructor(cause: unknown) {
    super('Retention run was not recorded in the audit log');
    this.name = 'RetentionAuditError';
    this.cause = cause;
  }
}

/** Fixed sentences only: nothing read from a row ever ends up in a reason. */
export const RETENTION_REASONS = {
  switchOff: 'deletion is switched off (RETENTION_DELETE_ENABLED is not true)',
  notReady: 'a backup or restore may be running on this database',
  stopped: 'a backup or restore may have started: the run stopped after a batch',
} as const;

export interface RetentionReport {
  mode: RetentionMode;
  /**
   * `completed`: the run did what it set out to do (a dry run reports; an apply run deleted what the plan
   * allowed or everything there was). `refused`: apply was asked for while the switch is off; nothing was
   * read or changed. `skipped`: apply was allowed, but a backup or restore may be running; nothing was
   * deleted. `stopped`: apply deleted some batches, then a backup or restore may have started.
   */
  outcome: 'completed' | 'refused' | 'skipped' | 'stopped';
  reason?: string;
  /** The operator's switch (RETENTION_DELETE_ENABLED) when this run started. Off by default. */
  deletionEnabled: boolean;
  /** The database's clock when the run started; every cutoff is derived from it. */
  databaseNow?: string;
  limits: { batchSize: number; maxRowsPerRun: number };
  outbox?: TablePlan & {
    days: number;
    cutoff: string;
    /** Every row by status: what the rule can never touch is visible too. */
    byStatus: Record<string, number>;
    /** COMPLETED rows without a completion time: never eligible. */
    completedWithoutTimestamp: number;
  };
  refreshTokens?: FamilyPlan & {
    graceDays: number;
    cutoff: string;
    totalTokens: number;
    totalFamilies: number;
  };
  coordination?: {
    state: CoordinationState;
    backupOrRestoreSessions: number;
    unreadableSessions: number;
  };
  /**
   * What this run deleted. Refresh tokens are a literal zero: no code deletes them yet (step S3). A dry
   * run, a refused run and a skipped run delete nothing.
   */
  deleted: { outbox: number; refreshTokens: 0 };
  /** Delete statements run (0 for a dry run). */
  batchesRun: number;
  durationMs: number;
  auditLogId: string;
}

interface Measured {
  now: Date;
  outboxCutoff: Date;
  tokenCutoff: Date;
  byStatus: Record<string, number>;
  outboxEligible: number;
  completedWithoutTimestamp: number;
  totalTokens: number;
  totalFamilies: number;
  /** Tokens per eligible family, in the order a run takes them (oldest first). */
  familySizes: number[];
  tools: number;
  unreadable: number;
}

/**
 * Data retention (ADR-041). A dry run works out what the rules WOULD prune and records that; it cannot
 * delete: the counting runs in a REPEATABLE READ, READ ONLY transaction, so PostgreSQL itself would
 * refuse a write there. An `apply` run (step S2) deletes COMPLETED outbox rows older than the period,
 * and nothing else, and only when the operator has switched deletion on. Cutoffs come from the
 * database's clock. The report is aggregate counts for the whole database, never per tenant or per user.
 *
 * The order of an apply run is fixed, and every step fails closed:
 *   1. switch off, or a backup/restore may be running  ->  nothing is deleted (audited as refused/skipped);
 *   2. the plan is read in the read-only snapshot (the same read a dry run does);
 *   3. a "started" audit entry is written BEFORE the first delete; if that fails, nothing is deleted;
 *   4. batches, each its own short transaction, never more than the batch size and never more than the
 *      run's allowance; the detector is read again before every batch after the first;
 *   5. the final audit entry; if it cannot be written the run fails (the counts go to the error log).
 * Refresh tokens are not pruned (step S3), and nothing here runs on a schedule (step S4).
 */
@Injectable()
export class RetentionService {
  private readonly log = new Logger(RetentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: RetentionConfig,
  ) {}

  async run(mode: RetentionMode = 'dry-run'): Promise<RetentionReport> {
    const started = performance.now();
    const settings = this.settings();
    const limits = { batchSize: settings.batchSize, maxRowsPerRun: settings.maxRowsPerRun };
    const deletionEnabled = this.config.deleteEnabled === true;
    const base = {
      mode,
      deletionEnabled,
      limits,
      deleted: { outbox: 0, refreshTokens: 0 as const },
      batchesRun: 0,
    };

    if (mode === 'apply' && !deletionEnabled) {
      // The default. Say so, and record that it was asked for.
      return this.finish(
        { ...base, outcome: 'refused' as const, reason: RETENTION_REASONS.switchOff },
        started,
      );
    }

    let measured: Measured;
    try {
      measured = await this.prisma.$transaction(
        async (tx) => {
          await this.beginReadOnly(tx);
          return this.measure(tx, settings);
        },
        { timeout: 60_000 },
      );
    } catch (error) {
      await this.recordFailure(mode, limits, error, base.deleted.outbox, base.batchesRun);
      throw error;
    }

    const plan = planRun(measured.outboxEligible, measured.familySizes, settings);
    const coordination = {
      state: evaluateCoordination({ tools: measured.tools, unreadable: measured.unreadable }),
      backupOrRestoreSessions: measured.tools,
      unreadableSessions: measured.unreadable,
    };
    const measuredReport = {
      ...base,
      databaseNow: measured.now.toISOString(),
      outbox: {
        ...plan.outbox,
        days: settings.outboxCompletedDays,
        cutoff: measured.outboxCutoff.toISOString(),
        byStatus: measured.byStatus,
        completedWithoutTimestamp: measured.completedWithoutTimestamp,
      },
      refreshTokens: {
        graceDays: settings.refreshTokenGraceDays,
        cutoff: measured.tokenCutoff.toISOString(),
        totalTokens: measured.totalTokens,
        totalFamilies: measured.totalFamilies,
        ...plan.refreshTokens,
      },
      coordination,
    };

    if (mode === 'dry-run') {
      return this.finish({ ...measuredReport, outcome: 'completed' as const }, started);
    }

    if (coordination.state !== 'clear') {
      return this.finish(
        { ...measuredReport, outcome: 'skipped' as const, reason: RETENTION_REASONS.notReady },
        started,
      );
    }
    return this.apply(
      measuredReport,
      measured.outboxCutoff,
      plan.outbox.wouldDelete,
      settings,
      started,
    );
  }

  /** The delete phase of an apply run (see the class comment for the order and why). */
  private async apply(
    measuredReport: Omit<RetentionReport, 'outcome' | 'durationMs' | 'auditLogId'>,
    cutoff: Date,
    allowed: number,
    settings: RetentionSettings,
    started: number,
  ): Promise<RetentionReport> {
    const limits = measuredReport.limits;
    // Nothing to delete: no delete statement will run, so there is nothing to announce first.
    if (allowed > 0) {
      // Before the first delete. If the entry cannot be written this throws and NOTHING is deleted.
      await this.audit({ ...measuredReport, outcome: 'started' });
    }

    let deleted = 0;
    let batches = 0;
    let stoppedEarly = false;
    try {
      while (deleted < allowed) {
        if (batches > 0 && (await this.coordinationNow()) !== 'clear') {
          stoppedEarly = true;
          break;
        }
        const limit = nextBatchLimit(settings.batchSize, allowed, deleted);
        const removed = await this.pruneBatch(cutoff, limit);
        batches += 1;
        deleted += removed;
        if (removed < limit) break; // fewer than asked for: nothing more is eligible right now
      }
    } catch (error) {
      await this.recordFailure('apply', limits, error, deleted, batches);
      throw error;
    }

    const report = {
      ...measuredReport,
      outcome: stoppedEarly ? ('stopped' as const) : ('completed' as const),
      ...(stoppedEarly ? { reason: RETENTION_REASONS.stopped } : {}),
      deleted: { outbox: deleted, refreshTokens: 0 as const },
      batchesRun: batches,
    };
    try {
      return await this.finish(report, started);
    } catch (error) {
      // The rows are gone and the record of it is not: say so where an operator will look (counts only).
      this.log.error(
        `retention apply deleted ${deleted} outbox rows in ${batches} batches, but its final audit entry could not be written`,
      );
      throw error;
    }
  }

  /** One delete statement (a method, so a test can make it fail or watch its limit). */
  protected pruneBatch(cutoff: Date, limit: number): Promise<number> {
    return pruneCompletedOutboxBatch(this.prisma, cutoff, limit);
  }

  /** The backup/restore detector read afresh (not from the run's snapshot). Anything but clear stops apply. */
  protected async coordinationNow(): Promise<CoordinationState> {
    const found = await this.readActivity(this.prisma);
    return evaluateCoordination(found);
  }

  /** The settings of this run (a method, so a test can narrow them). */
  protected settings(): RetentionSettings {
    const { outboxCompletedDays, refreshTokenGraceDays, batchSize, maxRowsPerRun } = this.config;
    return { outboxCompletedDays, refreshTokenGraceDays, batchSize, maxRowsPerRun };
  }

  /** The database's clock. The ONLY source of "now" for an eligibility decision. */
  protected async databaseTime(tx: Prisma.TransactionClient): Promise<Date> {
    const rows = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`;
    return one(rows).now;
  }

  /**
   * Makes the counting transaction READ ONLY and bounded. It is the first statement of the
   * transaction: from here on PostgreSQL itself rejects every write in it (the dry run cannot
   * delete, even through a bug). A separate method so a test can prove the transaction is read only.
   */
  protected async beginReadOnly(tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRawUnsafe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '30s'");
  }

  /** Everything the report needs, read in ONE snapshot of the (already read-only) transaction. */
  protected async measure(
    tx: Prisma.TransactionClient,
    settings: RetentionSettings,
  ): Promise<Measured> {
    const now = await this.databaseTime(tx);
    const outboxCutoff = cutoffFor(now, settings.outboxCompletedDays);
    const tokenCutoff = cutoffFor(now, settings.refreshTokenGraceDays);

    const statusRows = await tx.$queryRaw<{ status: string; n: number }[]>`
      SELECT "status"::text AS "status", count(*)::int AS "n" FROM "outbox_events" GROUP BY "status"`;
    const byStatus: Record<string, number> = {};
    for (const r of statusRows) byStatus[r.status] = r.n;

    const outbox = one(
      await tx.$queryRaw<{ eligible: number; untimed: number }[]>`
      SELECT
        count(*) FILTER (WHERE "status" = 'COMPLETED' AND "completedAt" < ${outboxCutoff}::timestamptz)::int AS "eligible",
        count(*) FILTER (WHERE "status" = 'COMPLETED' AND "completedAt" IS NULL)::int AS "untimed"
      FROM "outbox_events"`,
    );

    const totals = one(
      await tx.$queryRaw<{ tokens: number; families: number }[]>`
      SELECT count(*)::int AS "tokens", count(DISTINCT "familyId")::int AS "families" FROM "refresh_tokens"`,
    );
    // A family is eligible only if NO token of it is still inside the grace period; then ALL its
    // tokens are expired, so the count below is the whole family. Oldest family first.
    const families = await tx.$queryRaw<{ size: number }[]>`
      SELECT f."size"::int AS "size" FROM (
        SELECT t."familyId", count(*) AS "size", max(t."expiresAt") AS "last"
        FROM "refresh_tokens" t
        WHERE t."expiresAt" < ${tokenCutoff}::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM "refresh_tokens" o
            WHERE o."familyId" = t."familyId" AND o."expiresAt" >= ${tokenCutoff}::timestamptz)
        GROUP BY t."familyId") f
      ORDER BY f."last", f."familyId"`;

    const activity = await this.readActivity(tx);

    return {
      now,
      outboxCutoff,
      tokenCutoff,
      byStatus,
      outboxEligible: outbox.eligible,
      completedWithoutTimestamp: outbox.untimed,
      totalTokens: totals.tokens,
      totalFamilies: totals.families,
      familySizes: families.map((f) => f.size),
      tools: activity.tools,
      unreadable: activity.unreadable,
    };
  }

  /**
   * Is a backup or restore running on this database? (ADR-041, decision 11, layer b.) Read in the run's
   * snapshot for the plan and read afresh (a plain connection) between batches.
   */
  protected async readActivity(
    db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  ): Promise<{ tools: number; unreadable: number }> {
    // Is a backup or restore running on this database? (ADR-041, decision 11, layer b.) PostgreSQL
    // names pg_dump and pg_restore sessions itself, and shows that name to every role. A role without
    // pg_read_all_stats cannot inspect ANOTHER role's session (backend type and state are NULL), so
    // those sessions are not skipped but counted as "unreadable", which means "unknown", never "clear".
    // No filter on backend_type: that is exactly the column that is NULL for such sessions. Rows
    // without a role (autovacuum and other background processes) are not sessions of a person or tool.
    return one(
      await db.$queryRaw<{ tools: number; unreadable: number }[]>`
      SELECT
        count(*) FILTER (WHERE "application_name" IN ('pg_dump', 'pg_restore'))::int AS "tools",
        count(*) FILTER (
          WHERE "usename" IS NOT NULL AND ("backend_type" IS NULL OR "application_name" IS NULL)
        )::int AS "unreadable"
      FROM "pg_stat_activity"
      WHERE "datname" = current_database() AND "pid" <> pg_backend_pid()`,
    );
  }

  /**
   * Writes the run's audit entry (counts and settings only: no ids, no emails, no payloads) and returns
   * the report. If the entry cannot be written the run fails: a report nobody can find in the audit
   * log is not returned.
   */
  private async finish(
    report: Omit<RetentionReport, 'durationMs' | 'auditLogId'>,
    started: number,
  ): Promise<RetentionReport> {
    const durationMs = Math.round(performance.now() - started);
    const auditLogId = await this.audit({ ...report, durationMs });
    const full: RetentionReport = { ...report, durationMs, auditLogId };
    this.log.log(
      `retention ${report.mode} ${report.outcome}: outbox eligible ${report.outbox?.eligible ?? '-'}, ` +
        `refresh tokens eligible ${report.refreshTokens?.eligibleTokens ?? '-'} (${report.refreshTokens?.eligibleFamilies ?? '-'} families, ${report.refreshTokens?.oversized.families ?? '-'} oversized), ` +
        `deleted ${report.deleted.outbox} outbox rows in ${report.batchesRun} batches`,
    );
    return full;
  }

  private async audit(metadata: object): Promise<string> {
    try {
      const row = await this.prisma.auditLog.create({
        data: {
          action: RETENTION_AUDIT_ACTION,
          actorId: null,
          organizationId: null,
          targetType: 'retention',
          metadata: metadata as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      return row.id;
    } catch (error) {
      this.log.error('Could not record the retention run in the audit log', error as Error);
      throw new RetentionAuditError(error);
    }
  }

  /**
   * A run that failed (while measuring, or in the middle of deleting) leaves a trace: the error's class
   * only, never its text, and how much it had deleted before it failed.
   */
  private async recordFailure(
    mode: RetentionMode,
    limits: RetentionReport['limits'],
    error: unknown,
    deletedOutbox: number,
    batchesRun: number,
  ): Promise<void> {
    this.log.error(
      `retention ${mode} failed after ${deletedOutbox} deleted outbox rows`,
      error as Error,
    );
    try {
      await this.audit({
        mode,
        outcome: 'failed',
        deletionEnabled: this.config.deleteEnabled === true,
        limits,
        deleted: { outbox: deletedOutbox, refreshTokens: 0 },
        batchesRun,
        errorType: error instanceof Error ? error.name : 'unknown',
      });
    } catch {
      // Already logged by `audit`; the original error is the one the caller needs.
    }
  }
}
