import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Prisma } from '@worksync/database';
import { PrismaService } from '../prisma/prisma.service';
import {
  tryAcquireMaintenanceLock,
  type MaintenanceLockHandle,
  type MaintenanceLockResult,
} from './maintenance-lock';
import { RetentionBusyError, pruneCompletedOutboxBatch } from './outbox-prune';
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
  lockBusy: 'another retention run is running on this database',
  batchBusy:
    'another maintenance operation (a backup, a restore or a drill) is running: a batch changed nothing and the run stopped',
} as const;

export interface RetentionReport {
  mode: RetentionMode;
  /**
   * `completed`: the run did what it set out to do (a dry run reports; an apply run deleted what the plan
   * allowed or everything there was). `refused`: apply was asked for while the switch is off; nothing was
   * read or changed. `skipped`: apply was allowed, but a backup or restore may be running; nothing was
   * deleted. `stopped`: apply deleted some batches (or none), then a backup or restore started or may have
   * started: the run stopped (`reason` says which check stopped it).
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
   * The RUN lock (`worksync:retention-run`, ADR-041 decision 11(a), steps S4 and S4R). `held`: this run held
   * it from before the first delete to the end. `busy`: another retention run held it, so nothing was
   * deleted. `not-taken`: a dry run (read only, no lock), or a run that ended before the lock was needed
   * (refused, or the detector said no). A backup or restore holding the SHARED key shows up differently:
   * as a `stopped` outcome (a batch refused), never as `busy`.
   */
  maintenanceLock: 'held' | 'busy' | 'not-taken';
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
 *   1. switch off  ->  nothing is read or deleted (audited as refused);
 *   2. the plan is read in the read-only snapshot (the same read a dry run does);
 *   3. a backup/restore may be running (the detector)  ->  nothing is deleted (audited as skipped);
 *   4. the RUN lock (`worksync:retention-run`) is taken on a dedicated connection (step S4): held by another
 *      retention run  ->  nothing is deleted (audited as skipped); it cannot be taken or checked  ->  the
 *      run fails (audited), because "unknown" is never read as "free";
 *   5. a "started" audit entry is written BEFORE the first delete; if that fails, nothing is deleted;
 *   6. batches, each its own short transaction, never more than the batch size and never more than the
 *      run's allowance; before EVERY batch the run lock is confirmed with the database (a lost lock fails
 *      the run) and, after the first, the detector is read again. INSIDE every batch transaction, before
 *      its DELETE, the shared maintenance key (the backup tool's `worksync:maintenance`) is tried as a
 *      transaction lock (step S4R, `outbox-prune.ts`): held by a backup or restore  ->  that batch
 *      deleted nothing and the run stops (audited as stopped). This is what keeps a delete from ever
 *      overlapping a backup or restore, whatever happens to the run lock's connection;
 *   7. the final audit entry (the run lock is still held), then the run lock is released; if the entry cannot be
 *      written the run fails (the counts go to the error log). The lock is released on every path.
 * Refresh tokens are not pruned (step S3), and nothing here runs on a schedule.
 */
@Injectable()
export class RetentionService implements OnModuleDestroy {
  private readonly log = new Logger(RetentionService.name);
  /** Locks this process holds right now, so shutting down in the middle of a run releases them. */
  private heldLocks: MaintenanceLockHandle[] = [];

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
      maintenanceLock: 'not-taken' as 'held' | 'busy' | 'not-taken',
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

    // The maintenance lock (ADR-041, decision 11(a)), taken BEFORE anything is announced or deleted.
    let acquired: MaintenanceLockResult;
    try {
      acquired = await this.acquireMaintenanceLock();
    } catch (error) {
      // The lock could not be taken or checked: its state is unknown, which is never "free".
      await this.recordFailure(mode, limits, error, base.deleted.outbox, base.batchesRun);
      throw error;
    }
    if (!acquired.acquired) {
      return this.finish(
        {
          ...measuredReport,
          maintenanceLock: 'busy' as const,
          outcome: 'skipped' as const,
          reason: RETENTION_REASONS.lockBusy,
        },
        started,
      );
    }
    const lock = acquired.lock;
    this.heldLocks.push(lock);
    try {
      return await this.apply(
        { ...measuredReport, maintenanceLock: 'held' as const },
        measured.outboxCutoff,
        plan.outbox.wouldDelete,
        settings,
        started,
        lock,
      );
    } finally {
      // Success, failure or shutdown: the lock never outlives the run.
      this.heldLocks = this.heldLocks.filter((held) => held !== lock);
      await lock.release();
    }
  }

  /** A process that is shutting down in the middle of a run gives its lock back (and the run then fails). */
  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.heldLocks.map((lock) => lock.release()));
  }

  /** The delete phase of an apply run (see the class comment for the order and why). */
  private async apply(
    measuredReport: Omit<RetentionReport, 'outcome' | 'durationMs' | 'auditLogId'>,
    cutoff: Date,
    allowed: number,
    settings: RetentionSettings,
    started: number,
    lock: MaintenanceLockHandle,
  ): Promise<RetentionReport> {
    const limits = measuredReport.limits;
    // Nothing to delete: no delete statement will run, so there is nothing to announce first.
    if (allowed > 0) {
      // Before the first delete. If the entry cannot be written this throws and NOTHING is deleted.
      await this.audit({ ...measuredReport, outcome: 'started' });
    }

    let deleted = 0;
    let batches = 0;
    let stoppedReason: string | undefined;
    try {
      while (deleted < allowed) {
        // Before EVERY batch: ask the database, on the run lock's own connection, whether it is still
        // held. A lost lock throws, and the run fails with what it has deleted so far recorded.
        await lock.assertHeld();
        if (batches > 0 && (await this.coordinationNow()) !== 'clear') {
          stoppedReason = RETENTION_REASONS.stopped;
          break;
        }
        const limit = nextBatchLimit(settings.batchSize, allowed, deleted);
        let removed: number;
        try {
          removed = await this.pruneBatch(cutoff, limit);
        } catch (error) {
          if (error instanceof RetentionBusyError) {
            // The batch's own transaction found the shared key held (a backup or restore started): it
            // deleted nothing. This is a stop, not a failure: earlier batches stay done and are reported.
            stoppedReason = RETENTION_REASONS.batchBusy;
            break;
          }
          throw error;
        }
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
      outcome: stoppedReason ? ('stopped' as const) : ('completed' as const),
      ...(stoppedReason ? { reason: stoppedReason } : {}),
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

  /**
   * One delete batch (a method, so a test can make it fail or watch its limit). It takes the shared
   * maintenance key inside its own transaction before deleting, and throws RetentionBusyError, having
   * deleted nothing, when a backup or restore holds it (see `pruneCompletedOutboxBatch`).
   */
  protected pruneBatch(cutoff: Date, limit: number): Promise<number> {
    return pruneCompletedOutboxBatch(this.prisma, cutoff, limit);
  }

  /**
   * Takes the RUN lock (`worksync:retention-run`) on a dedicated connection, once, without waiting (a
   * method, so a test can make it busy, make it fail, or hand in a lock that breaks). It keeps two
   * retention runs apart; it is NOT what keeps a delete away from a backup (the shared key, inside each
   * batch transaction, does that).
   */
  protected acquireMaintenanceLock(): Promise<MaintenanceLockResult> {
    return tryAcquireMaintenanceLock(this.config.databaseUrl);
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
