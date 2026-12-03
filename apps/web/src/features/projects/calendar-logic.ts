/** Month-grid maths for the calendar view. Weeks start on Monday. All dates are "YYYY-MM-DD" (UTC). */

export interface CalendarDay {
  iso: string; // "2026-12-31"
  day: number; // 1..31
  inMonth: boolean; // false for the greyed-out days of the neighbouring months
}

const pad = (n: number) => String(n).padStart(2, '0');
export const toIso = (d: Date) =>
  `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/** 5 or 6 rows of 7 days covering the whole month. `month` is 0-11. */
export function buildMonthGrid(year: number, month: number): CalendarDay[] {
  const first = new Date(Date.UTC(year, month, 1));
  const lead = (first.getUTCDay() + 6) % 7; // days from Monday back to the 1st
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const cells = Math.ceil((lead + daysInMonth) / 7) * 7;
  const days: CalendarDay[] = [];
  for (let i = 0; i < cells; i++) {
    const d = new Date(Date.UTC(year, month, 1 - lead + i));
    days.push({ iso: toIso(d), day: d.getUTCDate(), inMonth: d.getUTCMonth() === month });
  }
  return days;
}

/** Move by whole months: shiftMonth(2026, 11, 1) -> { year: 2027, month: 0 }. */
export function shiftMonth(
  year: number,
  month: number,
  delta: number,
): { year: number; month: number } {
  const d = new Date(Date.UTC(year, month + delta, 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() };
}

export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
