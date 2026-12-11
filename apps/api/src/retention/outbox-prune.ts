import type { Prisma } from '@worksync/database';

/** The shape of what `PrismaService.$transaction` needs here (a test can hand in anything with it). */
export interface Transactional {
  $transaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { timeout?: number },
  ): Promise<T>;
}

/** A delete statement removed more rows than it was allowed to: it was rolled back, nothing was deleted. */
export class RetentionLimitError extends Error {
  constructor(
    readonly limit: number,
    readonly removed: number,
  ) {
    super(`A retention batch removed ${removed} rows, more than its limit of ${limit}`);
    this.name = 'RetentionLimitError';
  }
}

/**
 * THE ONLY place in the application that deletes outbox rows (ADR-041, decision 1; step S2).
 *
 * One batch, one statement, one short transaction. A row goes only if it is COMPLETED and its
 * `completedAt` is strictly before `cutoff` (a row exactly on the cutoff stays; PENDING, DISPATCHED,
 * PROCESSING and FAILED rows, and rows without a completion time, can never match). The condition is
 * stated twice, in the selection and again in the DELETE, so the row is checked when it is removed and
 * not only when it was picked. `FOR UPDATE SKIP LOCKED` leaves alone any row another transaction is
 * touching at that moment (the next run takes it), and `LIMIT` caps the statement.
 *
 * WHY A MATERIALIZED CTE (found by the e2e tests, evidence in docs/backup-drills/2026-12-08-m3-s2/
 * limit-defect/). The obvious form, `DELETE ... WHERE id IN (SELECT id ... LIMIT n FOR UPDATE SKIP
 * LOCKED)`, does not guarantee the subquery runs once. On a table without statistics (any table that
 * grew faster than autovacuum analyzed it) PostgreSQL chose a Nested Loop Semi Join that ran the
 * subquery again for every row, each run locking and picking different rows, so `LIMIT 5` deleted all
 * 12 rows. `WITH picked AS MATERIALIZED (...)` is evaluated exactly once whatever the plan.
 *
 * AND A RUNTIME CHECK. Even so, a statement that reports more removed rows than its limit is not
 * trusted: the transaction is rolled back (the rows come back) and the run fails (RetentionLimitError).
 * The cap of the run therefore does not depend on the planner alone.
 *
 * Selection is by status and age ONLY: no organization, no user, no payload is read or compared, and
 * nothing is returned but the number of rows removed. A COMPLETED row is final: no worker path claims,
 * renews, releases or completes it again (every one of those writes requires PENDING, DISPATCHED or
 * PROCESSING), so removing it cannot disturb a lease or a fence (ADR-040).
 *
 * `cutoff` is derived by the caller from the database's clock; this function reads no clock. Plan
 * analysis (EXPLAIN ANALYZE on 2.4 million rows) found this needs no new index: see the evidence
 * directory above.
 */
export async function pruneCompletedOutboxBatch(
  db: Transactional,
  cutoff: Date,
  limit: number,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError('limit must be a positive integer');
  if (!Number.isFinite(cutoff.getTime())) throw new RangeError('cutoff must be a valid date');
  return db.$transaction(
    async (tx) => {
      // Bounded: a statement that runs long, or waits for a lock, fails instead of piling up.
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '30s'");
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '5s'");
      const removed = await tx.$executeRaw`
        WITH "picked" AS MATERIALIZED (
          SELECT "id" FROM "outbox_events"
          WHERE "status" = 'COMPLETED'
            AND "completedAt" < ${cutoff}::timestamptz
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED)
        DELETE FROM "outbox_events"
        USING "picked"
        WHERE "outbox_events"."id" = "picked"."id"
          AND "outbox_events"."status" = 'COMPLETED'
          AND "outbox_events"."completedAt" < ${cutoff}::timestamptz`;
      // Throwing inside the transaction rolls the delete back.
      if (removed > limit) throw new RetentionLimitError(limit, removed);
      return removed;
    },
    { timeout: 60_000 },
  );
}
