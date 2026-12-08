import { isoWeek, planRetention, type BackupRef } from './retention';

const at = (iso: string): BackupRef => ({ id: iso, createdAt: new Date(iso) });
const daily = (count: number, from: string, hour = 2): BackupRef[] =>
  Array.from({ length: count }, (_, i) => {
    const d = new Date(from);
    d.setUTCDate(d.getUTCDate() - i);
    d.setUTCHours(hour, 30);
    return at(d.toISOString());
  });

describe('retention plan (7 daily + 4 weekly, read only)', () => {
  const now = new Date('2026-12-07T10:00:00Z'); // a Monday, ISO week 2026-W50

  it('computes ISO weeks in UTC', () => {
    expect(isoWeek(new Date('2026-12-07T00:00:00Z'))).toBe('2026-W50');
    expect(isoWeek(new Date('2026-12-06T23:59:59Z'))).toBe('2026-W49');
    expect(isoWeek(new Date('2027-01-03T12:00:00Z'))).toBe('2026-W53');
    expect(isoWeek(new Date('2024-12-30T12:00:00Z'))).toBe('2025-W01');
  });

  it('keeps everything while there are fewer than 8 backups', () => {
    const plan = planRetention(daily(5, '2026-12-07'), now);
    expect(plan.wouldPrune).toEqual([]);
    expect(plan.keep).toHaveLength(5);
  });

  it('keeps the newest 7 days and the last backup of each of the 4 previous weeks', () => {
    const backups = daily(60, '2026-12-07');
    const plan = planRetention(backups, now);
    const kept = new Map(plan.keep.map((k) => [k.id, k.reasons]));
    // 7 dailies: 2026-12-07 back to 2026-12-01
    for (let i = 0; i < 7; i++) expect(kept.get(backups[i]!.id)).toContain('daily');
    expect(kept.has(backups[7]!.id) && kept.get(backups[7]!.id)!.includes('daily')).toBe(false);
    // weeks W49..W46 (the four before the current one): the newest backup of each is its Sunday
    const weekly = plan.keep
      .filter((k) => k.reasons.includes('weekly'))
      .map((k) => k.id.slice(0, 10));
    expect(weekly.sort()).toEqual(['2026-11-15', '2026-11-22', '2026-11-29', '2026-12-06']);
    // 7 dailies + 4 weeklies, of which 2026-12-06 is both: 10 distinct backups kept
    expect(plan.keep).toHaveLength(10);
    expect(plan.keep.length + plan.wouldPrune.length).toBe(60);
  });

  it('keeps only the newest of several backups in one day', () => {
    const two = [at('2026-12-07T02:30:00.000Z'), at('2026-12-07T14:00:00.000Z')];
    const plan = planRetention(two, new Date('2026-12-07T15:00:00Z'));
    expect(plan.keep.map((k) => k.id)).toEqual(['2026-12-07T14:00:00.000Z']);
    expect(plan.wouldPrune).toEqual(['2026-12-07T02:30:00.000Z']);
  });

  it('counts days that have a backup, not calendar days (gaps do not shorten the history)', () => {
    const sparse = [0, 3, 6, 9, 12, 15, 18, 21, 24].map(
      (d) => daily(1, new Date(Date.UTC(2026, 11, 7 - d)).toISOString())[0]!,
    );
    const plan = planRetention(sparse, now);
    expect(plan.keep.filter((k) => k.reasons.includes('daily'))).toHaveLength(7);
  });

  it('is empty-safe and never mutates its input', () => {
    expect(planRetention([], now)).toEqual({ keep: [], wouldPrune: [] });
    const input = daily(10, '2026-12-07');
    const copy = [...input];
    planRetention(input, now);
    expect(input).toEqual(copy);
  });
});
