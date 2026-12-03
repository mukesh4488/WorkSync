import { describe, expect, it } from 'vitest';
import { buildMonthGrid, shiftMonth } from './calendar-logic';

describe('buildMonthGrid', () => {
  it('starts on a Monday and always holds whole weeks', () => {
    for (const [year, month] of [
      [2026, 11],
      [2026, 1],
      [2027, 0],
      [2028, 1],
    ] as const) {
      const grid = buildMonthGrid(year, month);
      expect(grid.length % 7).toBe(0);
      expect(new Date(`${grid[0]!.iso}T00:00:00Z`).getUTCDay()).toBe(1); // Monday
    }
  });

  it('marks which days belong to the month', () => {
    const grid = buildMonthGrid(2026, 11); // December 2026 starts on a Tuesday
    expect(grid[0]).toEqual({ iso: '2026-11-30', day: 30, inMonth: false });
    expect(grid[1]).toEqual({ iso: '2026-12-01', day: 1, inMonth: true });
    expect(grid.filter((d) => d.inMonth)).toHaveLength(31);
    expect(grid.at(-1)!.inMonth).toBe(false); // trailing days of January
  });

  it('handles leap years', () => {
    expect(buildMonthGrid(2028, 1).filter((d) => d.inMonth)).toHaveLength(29);
    expect(buildMonthGrid(2027, 1).filter((d) => d.inMonth)).toHaveLength(28);
  });

  it('uses as many weeks as the month needs (4, 5 or 6 rows)', () => {
    // Feb 2027 starts on a Monday and has 28 days: exactly 4 weeks.
    expect(buildMonthGrid(2027, 1).length).toBe(28);
    // Dec 2026 starts on a Tuesday (1 leading day) + 31 days = 32 cells -> 5 weeks.
    expect(buildMonthGrid(2026, 11).length).toBe(35);
    // Aug 2026 starts on a Saturday (5 leading days) + 31 days = 36 cells -> 6 weeks.
    expect(buildMonthGrid(2026, 7).length).toBe(42);
  });
});

describe('shiftMonth', () => {
  it('rolls over year boundaries in both directions', () => {
    expect(shiftMonth(2026, 11, 1)).toEqual({ year: 2027, month: 0 });
    expect(shiftMonth(2026, 0, -1)).toEqual({ year: 2025, month: 11 });
    expect(shiftMonth(2026, 5, 0)).toEqual({ year: 2026, month: 5 });
  });
});
