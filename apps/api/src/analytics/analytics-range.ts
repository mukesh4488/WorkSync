import { ANALYTICS_DEFAULT_DAYS, ANALYTICS_MAX_DAYS, todayIso } from '@worksync/shared';

export interface ResolvedRange {
  from: string;
  to: string;
  /** Start of the first day (UTC), and the start of the day AFTER the last day. */
  start: Date;
  endExclusive: Date;
  /** Every day of the range, oldest first. */
  days: string[];
}

const DAY = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Turns the optional `from` and `to` into a whole-day (UTC) range. Defaults to the last
 * 30 days up to today. Returns an error message when the range is not allowed.
 */
export function resolveRange(
  from: string | undefined,
  to: string | undefined,
  now: Date = new Date(),
): ResolvedRange | { error: string } {
  const end = to ?? todayIso(now);
  const endMs = Date.parse(`${end}T00:00:00.000Z`);
  const start = from ?? day(endMs - (ANALYTICS_DEFAULT_DAYS - 1) * DAY);
  const startMs = Date.parse(`${start}T00:00:00.000Z`);
  if (startMs > endMs) return { error: 'The start date must not be after the end date' };
  const count = Math.round((endMs - startMs) / DAY) + 1;
  if (count > ANALYTICS_MAX_DAYS) return { error: `Choose at most ${ANALYTICS_MAX_DAYS} days` };
  return {
    from: start,
    to: end,
    start: new Date(startMs),
    endExclusive: new Date(endMs + DAY),
    days: Array.from({ length: count }, (_, i) => day(startMs + i * DAY)),
  };
}
