/**
 * Which backups the retention policy keeps: 7 daily and 4 weekly (ADR-037, decision 2).
 *
 *  - Daily: the newest backup of each of the 7 most recent UTC days that have a backup.
 *  - Weekly: the newest backup of each of the 4 most recent ISO weeks (Monday to Sunday, UTC)
 *    BEFORE the current one, so the weekly copies reach back 4 to 5 weeks, beyond the daily ones.
 *
 * This file only PLANS. Nothing in the backup tool deletes a backup: deleting old backups is part
 * of the data-retention work (M3) and stays off until the restore drill has passed.
 */
export interface BackupRef {
  id: string;
  createdAt: Date;
}

export interface RetentionPlan {
  keep: { id: string; reasons: ('daily' | 'weekly')[] }[];
  /** Backups the policy would remove once pruning is enabled. NOTHING is removed by this tool. */
  wouldPrune: string[];
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** ISO week key such as 2026-W49, computed in UTC. */
export function isoWeek(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export const DAILY_KEEP = 7;
export const WEEKLY_KEEP = 4;

export function planRetention(backups: BackupRef[], now: Date): RetentionPlan {
  const newestFirst = [...backups].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const reasons = new Map<string, Set<'daily' | 'weekly'>>();
  const add = (id: string, reason: 'daily' | 'weekly'): void => {
    reasons.set(id, (reasons.get(id) ?? new Set()).add(reason));
  };

  const seenDays = new Set<string>();
  for (const backup of newestFirst) {
    const day = utcDay(backup.createdAt);
    if (seenDays.has(day)) continue;
    if (seenDays.size >= DAILY_KEEP) break;
    seenDays.add(day);
    add(backup.id, 'daily');
  }

  const currentWeek = isoWeek(now);
  const seenWeeks = new Set<string>();
  for (const backup of newestFirst) {
    const week = isoWeek(backup.createdAt);
    if (week >= currentWeek || seenWeeks.has(week)) continue;
    if (seenWeeks.size >= WEEKLY_KEEP) break;
    seenWeeks.add(week);
    add(backup.id, 'weekly');
  }

  return {
    keep: newestFirst
      .filter((b) => reasons.has(b.id))
      .map((b) => ({ id: b.id, reasons: [...reasons.get(b.id)!] })),
    wouldPrune: newestFirst.filter((b) => !reasons.has(b.id)).map((b) => b.id),
  };
}
