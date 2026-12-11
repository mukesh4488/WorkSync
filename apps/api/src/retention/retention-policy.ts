/**
 * The retention rules as plain functions and constants (ADR-041). Nothing here touches a database,
 * a clock or a file: it is the written-down policy, so it can be tested to the second.
 *
 * What may be pruned (and nothing else, ever, by this feature):
 *   - outbox rows with status COMPLETED whose `completedAt` is older than the outbox period;
 *   - a refresh-token FAMILY in which every token has been expired for longer than the grace period.
 * Never pruned: PENDING, DISPATCHED, PROCESSING and FAILED outbox rows (any age), audit logs, and
 * every other table (github_events, workflow_executions, notifications, activities, backups: deferred).
 *
 * Every comparison is strict ("older than"): a row exactly on the boundary is kept. The cutoff is
 * `now - N days` where `now` is the DATABASE's clock, read once per run by the caller; a day is 24 hours.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

/** The approved defaults (ADR-037 decision 5, ADR-041). */
export const RETENTION_DEFAULTS = {
  outboxCompletedDays: 30,
  refreshTokenGraceDays: 30,
  batchSize: 1_000,
  maxRowsPerRun: 10_000,
} as const;

/** The most a setting can be moved: the periods may be lengthened but never made dangerously short. */
export const RETENTION_BOUNDS = {
  minDays: 7,
  maxDays: 3_650,
  minBatchSize: 1,
  maxBatchSize: 5_000,
  maxRowsCeiling: 100_000,
} as const;

export interface RetentionSettings {
  /** COMPLETED outbox rows older than this many days are eligible. */
  outboxCompletedDays: number;
  /** A refresh-token family is eligible when all its tokens expired more than this many days ago. */
  refreshTokenGraceDays: number;
  /** Most rows deleted by one statement (apply only; the dry run reports how many batches it would take). */
  batchSize: number;
  /** Most rows deleted by one run, in total over all tables. */
  maxRowsPerRun: number;
}

/**
 * `dry-run` counts and reports. `apply` deletes (S2: completed outbox rows only), and only when the
 * operator's switch is on; otherwise it is refused and audited.
 */
export type RetentionMode = 'dry-run' | 'apply';

export const OUTBOX_PRUNABLE_STATUS = 'COMPLETED' as const;

/** The instant `days` days before `now` (24-hour days). Rows strictly older than it are eligible. */
export function cutoffFor(now: Date, days: number): Date {
  if (!Number.isFinite(now.getTime())) throw new RangeError('now must be a valid date');
  if (!Number.isInteger(days) || days < RETENTION_BOUNDS.minDays) {
    throw new RangeError(
      `retention period must be a whole number of at least ${RETENTION_BOUNDS.minDays} days`,
    );
  }
  return new Date(now.getTime() - days * DAY_MS);
}

/**
 * The outbox rule. Only a COMPLETED row with a recorded completion time strictly before the cutoff.
 * A null `completedAt` is never eligible (we cannot say how old it is), and neither is any status
 * other than COMPLETED, however old.
 */
export function isOutboxRowPrunable(
  row: { status: string; completedAt: Date | null },
  cutoff: Date,
): boolean {
  return (
    row.status === OUTBOX_PRUNABLE_STATUS &&
    row.completedAt !== null &&
    row.completedAt.getTime() < cutoff.getTime()
  );
}

/**
 * The refresh-token rule, for one family: given the expiry of EVERY token in it. An empty family
 * is not a family. One live (or recently expired) token keeps the whole family.
 */
export function isRefreshFamilyPrunable(expiries: readonly Date[], cutoff: Date): boolean {
  return expiries.length > 0 && expiries.every((e) => e.getTime() < cutoff.getTime());
}

export interface TablePlan {
  /** Rows that meet the rule right now. */
  eligible: number;
  /** Rows a run would delete now (never more than the share of the run cap). */
  wouldDelete: number;
  /** How many batches that is. */
  batches: number;
}

/**
 * What a run would do with refresh-token families. A family is ALWAYS handled whole: all its tokens
 * in one batch and one transaction, or none of them (ADR-041, decision 6). Sizes are in tokens.
 */
export interface FamilyPlan {
  eligibleFamilies: number;
  eligibleTokens: number;
  /** Families that fit into this run, and their tokens (= the rows this run would delete). */
  selectedFamilies: number;
  wouldDelete: number;
  /** Batches those families are packed into (a family larger than a batch is a batch of its own). */
  batches: number;
  /** Eligible, but not into what is left of THIS run's cap: they are tried again by the next run. */
  deferred: { families: number; tokens: number };
  /** Larger than the whole run cap: no run can ever take them. Reported, never split. */
  oversized: { families: number; tokens: number; largest: number };
}

function plan(eligible: number, allowed: number, batchSize: number): TablePlan {
  const wouldDelete = Math.max(0, Math.min(eligible, allowed));
  return { eligible, wouldDelete, batches: Math.ceil(wouldDelete / batchSize) };
}

/**
 * How many batches whole families need. Families are taken in order and added to the current batch
 * while the batch stays within `batchSize` rows; a family larger than `batchSize` is a batch on its
 * own. A family is never divided: that is the only reason a batch can exceed `batchSize`.
 */
export function packFamilies(sizes: readonly number[], batchSize: number): number {
  let batches = 0;
  let current = 0;
  for (const size of sizes) {
    if (size > batchSize) {
      if (current > 0) batches += 1;
      batches += 1;
      current = 0;
    } else if (current + size > batchSize) {
      batches += 1;
      current = size;
    } else {
      current += size;
    }
  }
  return current > 0 ? batches + 1 : batches;
}

/**
 * Plans one run under the shared cap (ADR-041, decisions 6 and 2). Rows are deleted by the outbox
 * (one by one) and by refresh-token families (whole families only).
 *
 *  1. The outbox keeps a guaranteed half of the cap if it needs it; the families may use the rest.
 *  2. `familySizes` are the eligible families in the order a run takes them (oldest first). Each is
 *     taken only if it fits into what is left of the families' budget: a family that does not fit is
 *     `deferred` (a later run, or a later day with a smaller outbox backlog, may take it) and the
 *     scan CONTINUES with the next, smaller families. A family larger than the whole cap is
 *     `oversized`: it is skipped and reported, never split.
 *  3. The outbox then gets everything the families did not use, up to the cap.
 * Together a run never exceeds `maxRowsPerRun`.
 */
export function planRun(
  eligibleOutbox: number,
  familySizes: readonly number[],
  settings: Pick<RetentionSettings, 'batchSize' | 'maxRowsPerRun'>,
): { outbox: TablePlan; refreshTokens: FamilyPlan } {
  const { batchSize, maxRowsPerRun } = settings;
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new RangeError('invalid batch size');
  if (!Number.isInteger(maxRowsPerRun) || maxRowsPerRun < batchSize) {
    throw new RangeError('the run cap must be at least one batch');
  }
  if (!Number.isInteger(eligibleOutbox) || eligibleOutbox < 0)
    throw new RangeError('invalid count');
  const half = Math.floor(maxRowsPerRun / 2);
  let remaining = maxRowsPerRun - Math.min(eligibleOutbox, half);

  const selected: number[] = [];
  const deferred = { families: 0, tokens: 0 };
  const oversized = { families: 0, tokens: 0, largest: 0 };
  let eligibleTokens = 0;
  for (const size of familySizes) {
    if (!Number.isInteger(size) || size < 1)
      throw new RangeError('a family has at least one token');
    eligibleTokens += size;
    if (size > maxRowsPerRun) {
      oversized.families += 1;
      oversized.tokens += size;
      oversized.largest = Math.max(oversized.largest, size);
    } else if (size <= remaining) {
      selected.push(size);
      remaining -= size;
    } else {
      deferred.families += 1;
      deferred.tokens += size;
    }
  }
  const selectedTokens = selected.reduce((a, b) => a + b, 0);
  return {
    outbox: plan(eligibleOutbox, maxRowsPerRun - selectedTokens, batchSize),
    refreshTokens: {
      eligibleFamilies: familySizes.length,
      eligibleTokens,
      selectedFamilies: selected.length,
      wouldDelete: selectedTokens,
      batches: packFamilies(selected, batchSize),
      deferred,
      oversized,
    },
  };
}

/**
 * How many rows the next delete statement may take: one batch, but never more than what is left of
 * what this run is allowed to delete. A run therefore never exceeds `allowed` (itself at most the run
 * cap), and no statement exceeds `batchSize`.
 */
export function nextBatchLimit(batchSize: number, allowed: number, alreadyDeleted: number): number {
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new RangeError('invalid batch size');
  if (!Number.isInteger(allowed) || allowed < 0) throw new RangeError('invalid allowance');
  if (!Number.isInteger(alreadyDeleted) || alreadyDeleted < 0)
    throw new RangeError('invalid count');
  return Math.max(0, Math.min(batchSize, allowed - alreadyDeleted));
}

export type CoordinationState = 'clear' | 'busy' | 'unknown';

/**
 * Whether a backup or restore may be running against this database (ADR-041, decision 11, layer b).
 *  - `tools`: sessions of this database whose application name is pg_dump or pg_restore. PostgreSQL
 *    shows the application name of EVERY session to every role (checked on PostgreSQL 16, see
 *    docs/backup-drills/2026-12-08-m3-s1/), so a dump run by another role is still seen.
 *  - `unreadable`: sessions of a real role in this database that this role cannot inspect (what a
 *    role without `pg_read_all_stats` gets for another role's session: no backend type, no state),
 *    or whose application name is hidden. They might be a backup: "unknown", never "clear".
 * Anything found is not "clear", and apply must not run.
 */
export function evaluateCoordination(found: {
  tools: number;
  unreadable: number;
}): CoordinationState {
  if (found.tools > 0) return 'busy';
  if (found.unreadable > 0) return 'unknown';
  return 'clear';
}
