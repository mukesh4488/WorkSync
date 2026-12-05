import { resolveRange, type ResolvedRange } from './analytics-range';

const NOW = new Date('2026-12-06T15:30:00.000Z');
const ok = (r: ReturnType<typeof resolveRange>) => r as ResolvedRange;

describe('resolveRange', () => {
  it('defaults to the last 30 days, today included', () => {
    const r = ok(resolveRange(undefined, undefined, NOW));
    expect(r.to).toBe('2026-12-06');
    expect(r.from).toBe('2026-11-07');
    expect(r.days).toHaveLength(30);
    expect(r.days[0]).toBe('2026-11-07');
    expect(r.days[29]).toBe('2026-12-06');
  });
  it('covers whole UTC days, end exclusive', () => {
    const r = ok(resolveRange('2026-12-01', '2026-12-03', NOW));
    expect(r.days).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
    expect(r.start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(r.endExclusive.toISOString()).toBe('2026-12-04T00:00:00.000Z');
  });
  it('allows a single day, and counts across a leap day', () => {
    expect(ok(resolveRange('2028-02-29', '2028-02-29', NOW)).days).toEqual(['2028-02-29']);
    expect(ok(resolveRange('2028-02-28', '2028-03-01', NOW)).days).toHaveLength(3);
  });
  it('uses only `from` with today as the end, and only `to` with 30 days before it', () => {
    expect(ok(resolveRange('2026-12-04', undefined, NOW)).days).toHaveLength(3);
    expect(ok(resolveRange(undefined, '2026-01-31', NOW)).from).toBe('2026-01-02');
  });
  it('refuses a backwards or too long range', () => {
    expect(resolveRange('2026-12-05', '2026-12-01', NOW)).toEqual({ error: expect.any(String) });
    expect(resolveRange('2025-01-01', '2026-12-06', NOW)).toEqual({ error: expect.any(String) });
    expect(ok(resolveRange('2025-12-06', '2026-12-06', NOW)).days).toHaveLength(366);
  });
});
