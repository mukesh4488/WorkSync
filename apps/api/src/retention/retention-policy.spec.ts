import {
  DAY_MS,
  RETENTION_BOUNDS,
  RETENTION_DEFAULTS,
  cutoffFor,
  evaluateCoordination,
  isOutboxRowPrunable,
  isRefreshFamilyPrunable,
  nextBatchLimit,
  packFamilies,
  planRun,
} from './retention-policy';

const NOW = new Date('2026-12-08T12:00:00.000Z');
const SECOND = 1000;
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

describe('approved defaults (ADR-037 decision 5, ADR-041)', () => {
  it('are 30 days, 30 days, 1,000 per batch and 10,000 per run', () => {
    expect(RETENTION_DEFAULTS).toEqual({
      outboxCompletedDays: 30,
      refreshTokenGraceDays: 30,
      batchSize: 1000,
      maxRowsPerRun: 10000,
    });
  });
});

describe('cutoffFor', () => {
  it('is exactly N 24-hour days before now', () => {
    expect(cutoffFor(NOW, 30).getTime()).toBe(NOW.getTime() - 30 * DAY_MS);
    expect(cutoffFor(NOW, 30).toISOString()).toBe('2026-11-08T12:00:00.000Z');
  });

  it('does not depend on daylight saving or the time zone of the process', () => {
    const across = new Date('2026-03-30T00:30:00.000Z');
    expect(cutoffFor(across, 30).toISOString()).toBe('2026-02-28T00:30:00.000Z');
  });

  it('refuses a period shorter than the minimum, a fraction, or an invalid date', () => {
    expect(() => cutoffFor(NOW, RETENTION_BOUNDS.minDays - 1)).toThrow(RangeError);
    expect(() => cutoffFor(NOW, 0)).toThrow(RangeError);
    expect(() => cutoffFor(NOW, 30.5)).toThrow(RangeError);
    expect(() => cutoffFor(NOW, Number.NaN)).toThrow(RangeError);
    expect(() => cutoffFor(new Date('nope'), 30)).toThrow(RangeError);
  });
});

describe('isOutboxRowPrunable (COMPLETED rows only, strictly older than the cutoff)', () => {
  const cutoff = cutoffFor(NOW, 30);

  it('prunes a COMPLETED row 30 days and one second old', () => {
    expect(
      isOutboxRowPrunable({ status: 'COMPLETED', completedAt: at(-30 * DAY_MS - SECOND) }, cutoff),
    ).toBe(true);
  });

  it('keeps a COMPLETED row exactly 30 days old (the boundary is not eligible)', () => {
    expect(
      isOutboxRowPrunable({ status: 'COMPLETED', completedAt: at(-30 * DAY_MS) }, cutoff),
    ).toBe(false);
  });

  it('keeps a COMPLETED row 30 days minus one second old', () => {
    expect(
      isOutboxRowPrunable({ status: 'COMPLETED', completedAt: at(-30 * DAY_MS + SECOND) }, cutoff),
    ).toBe(false);
  });

  it('keeps a COMPLETED row with a null completedAt, however old the row is', () => {
    expect(isOutboxRowPrunable({ status: 'COMPLETED', completedAt: null }, cutoff)).toBe(false);
  });

  it.each(['PENDING', 'DISPATCHED', 'PROCESSING', 'FAILED', 'completed', ''])(
    'never prunes status %p, even if it has an ancient completedAt',
    (status) => {
      expect(isOutboxRowPrunable({ status, completedAt: at(-3650 * DAY_MS) }, cutoff)).toBe(false);
      expect(isOutboxRowPrunable({ status, completedAt: null }, cutoff)).toBe(false);
    },
  );
});

describe('isRefreshFamilyPrunable (a family goes only when every token is past the grace period)', () => {
  const cutoff = cutoffFor(NOW, 30);
  const old = at(-31 * DAY_MS);

  it('prunes a family whose tokens all expired more than 30 days ago', () => {
    expect(
      isRefreshFamilyPrunable([old, at(-40 * DAY_MS), at(-30 * DAY_MS - SECOND)], cutoff),
    ).toBe(true);
  });

  it('keeps a family with one token exactly on the boundary', () => {
    expect(isRefreshFamilyPrunable([old, at(-30 * DAY_MS)], cutoff)).toBe(false);
  });

  it('keeps a family with one token expired 30 days minus one second ago', () => {
    expect(isRefreshFamilyPrunable([old, at(-30 * DAY_MS + SECOND)], cutoff)).toBe(false);
  });

  it('keeps a family that has a live (unexpired) token, however old the others are', () => {
    expect(isRefreshFamilyPrunable([at(-400 * DAY_MS), at(14 * DAY_MS)], cutoff)).toBe(false);
  });

  it('is not eligible when it has no tokens at all', () => {
    expect(isRefreshFamilyPrunable([], cutoff)).toBe(false);
  });
});

const ones = (n: number) => Array.from({ length: n }, () => 1);

describe('planRun (batch 1,000, run cap 10,000, shared between the two tables)', () => {
  const settings = { batchSize: 1000, maxRowsPerRun: 10_000 };

  it('plans nothing when nothing is eligible', () => {
    expect(planRun(0, [], settings)).toEqual({
      outbox: { eligible: 0, wouldDelete: 0, batches: 0 },
      refreshTokens: {
        eligibleFamilies: 0,
        eligibleTokens: 0,
        selectedFamilies: 0,
        wouldDelete: 0,
        batches: 0,
        deferred: { families: 0, tokens: 0 },
        oversized: { families: 0, tokens: 0, largest: 0 },
      },
    });
  });

  it('rounds batches up and stays under the cap', () => {
    const p = planRun(2_500, ones(100), settings);
    expect(p.outbox).toEqual({ eligible: 2500, wouldDelete: 2500, batches: 3 });
    expect(p.refreshTokens).toMatchObject({ eligibleTokens: 100, wouldDelete: 100, batches: 1 });
  });

  it('never exceeds 10,000 rows in total, and gives each table half when both are large', () => {
    const p = planRun(50_000, ones(50_000), settings);
    expect(p.outbox.wouldDelete).toBe(5_000);
    expect(p.refreshTokens.wouldDelete).toBe(5_000);
    expect(p.outbox.wouldDelete + p.refreshTokens.wouldDelete).toBe(10_000);
  });

  it('gives a table what the other does not need (neither starves)', () => {
    const a = planRun(50_000, ones(100), settings);
    expect(a.outbox.wouldDelete).toBe(9_900);
    expect(a.refreshTokens.wouldDelete).toBe(100);
    const b = planRun(100, ones(50_000), settings);
    expect(b.outbox.wouldDelete).toBe(100);
    expect(b.refreshTokens.wouldDelete).toBe(9_900);
  });

  it('keeps the total within the cap for every combination of sizes', () => {
    for (const o of [0, 1, 999, 1000, 4999, 5000, 5001, 9999, 10_000, 10_001, 123_456]) {
      for (const t of [0, 1, 999, 1000, 4999, 5000, 5001, 9999, 10_000, 10_001, 123_456]) {
        const p = planRun(o, ones(t), settings);
        expect(p.outbox.wouldDelete + p.refreshTokens.wouldDelete).toBeLessThanOrEqual(10_000);
        expect(p.outbox.wouldDelete).toBeLessThanOrEqual(o);
        expect(p.refreshTokens.wouldDelete).toBeLessThanOrEqual(t);
        // Whatever fits is planned: nothing is left out while there is room.
        expect(p.outbox.wouldDelete + p.refreshTokens.wouldDelete).toBe(Math.min(o + t, 10_000));
      }
    }
  });

  it('refuses a cap smaller than one batch, an invalid batch size and nonsense sizes', () => {
    expect(() => planRun(1, [1], { batchSize: 1000, maxRowsPerRun: 999 })).toThrow(RangeError);
    expect(() => planRun(1, [1], { batchSize: 0, maxRowsPerRun: 10 })).toThrow(RangeError);
    expect(() => planRun(-1, [], settings)).toThrow(RangeError);
    expect(() => planRun(0, [0], settings)).toThrow(RangeError);
    expect(() => planRun(0, [1.5], settings)).toThrow(RangeError);
  });
});

describe('planRun: refresh-token families are never split (D2)', () => {
  const small = { batchSize: 2, maxRowsPerRun: 6 };

  it('takes only families that fit what is left, skips one that does not, and continues', () => {
    // Order = oldest first. No outbox backlog: the families may use the whole cap of 6.
    const p = planRun(0, [3, 4, 2, 1], small);
    expect(p.refreshTokens).toMatchObject({
      eligibleFamilies: 4,
      eligibleTokens: 10,
      selectedFamilies: 3, // 3, then 2, then 1: the 4 did not fit in the 3 left, the scan went on
      wouldDelete: 6,
      deferred: { families: 1, tokens: 4 },
      oversized: { families: 0, tokens: 0, largest: 0 },
    });
  });

  it('skips and reports a family larger than the whole cap, and carries on with the others', () => {
    const p = planRun(0, [9, 3, 2], small);
    expect(p.refreshTokens).toMatchObject({
      eligibleFamilies: 3,
      eligibleTokens: 14,
      selectedFamilies: 2,
      wouldDelete: 5,
      oversized: { families: 1, tokens: 9, largest: 9 },
      deferred: { families: 0, tokens: 0 },
    });
  });

  it('never takes an oversized family, not even into an otherwise empty run', () => {
    const p = planRun(0, [7], small);
    expect(p.refreshTokens.wouldDelete).toBe(0);
    expect(p.refreshTokens.selectedFamilies).toBe(0);
    expect(p.refreshTokens.oversized).toEqual({ families: 1, tokens: 7, largest: 7 });
  });

  it('a family exactly as large as the cap is taken (it is not oversized)', () => {
    const p = planRun(0, [6], small);
    expect(p.refreshTokens).toMatchObject({ selectedFamilies: 1, wouldDelete: 6 });
    expect(p.refreshTokens.oversized.families).toBe(0);
  });

  it('an outbox backlog keeps its half: a family that needs more is deferred, not squeezed in', () => {
    const p = planRun(20, [4, 3], small); // families may use 6 - min(20, 3) = 3
    expect(p.refreshTokens).toMatchObject({
      selectedFamilies: 1,
      wouldDelete: 3,
      deferred: { families: 1, tokens: 4 },
    });
    expect(p.outbox.wouldDelete).toBe(3);
    expect(p.outbox.wouldDelete + p.refreshTokens.wouldDelete).toBe(6);
  });

  it('what whole families leave unused goes to the outbox', () => {
    // Families may use 3 but the only family is 4: nothing is taken, so the outbox may use the cap.
    const p = planRun(20, [4], small);
    expect(p.refreshTokens.wouldDelete).toBe(0);
    expect(p.outbox.wouldDelete).toBe(6);
  });

  it('never exceeds the cap, and every selected family is whole, for many random mixes', () => {
    let seed = 11;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let round = 0; round < 500; round++) {
      const cap = 1 + Math.floor(rnd() * 40);
      const batch = 1 + Math.floor(rnd() * cap);
      const sizes = Array.from(
        { length: Math.floor(rnd() * 30) },
        () => 1 + Math.floor(rnd() * 50),
      );
      const outbox = Math.floor(rnd() * 60);
      const p = planRun(outbox, sizes, { batchSize: batch, maxRowsPerRun: cap });
      const f = p.refreshTokens;
      expect(p.outbox.wouldDelete + f.wouldDelete).toBeLessThanOrEqual(cap);
      // Every eligible family is selected, deferred or oversized: nothing is lost, nothing is split.
      expect(f.selectedFamilies + f.deferred.families + f.oversized.families).toBe(sizes.length);
      expect(f.wouldDelete + f.deferred.tokens + f.oversized.tokens).toBe(f.eligibleTokens);
      // The rows to delete are whole families: a subset of the given sizes, summing to wouldDelete.
      const taken = sizes.filter((s) => s <= cap).slice(); // candidates, in order
      let left = cap - Math.min(outbox, Math.floor(cap / 2));
      const expected: number[] = [];
      for (const s of taken) {
        if (s <= left) {
          expected.push(s);
          left -= s;
        }
      }
      expect(f.wouldDelete).toBe(expected.reduce((a, b) => a + b, 0));
      expect(f.selectedFamilies).toBe(expected.length);
      expect(f.batches).toBe(packFamilies(expected, batch));
    }
  });
});

describe('packFamilies (a family is never divided between batches)', () => {
  it('packs whole families into batches of at most batchSize rows', () => {
    expect(packFamilies([], 5)).toBe(0);
    expect(packFamilies([1, 1, 1], 5)).toBe(1);
    expect(packFamilies([3, 3], 5)).toBe(2);
    expect(packFamilies([2, 2, 1, 2], 5)).toBe(2);
  });

  it('puts a family larger than the batch into a batch of its own, whole', () => {
    expect(packFamilies([8], 5)).toBe(1);
    expect(packFamilies([2, 8, 2], 5)).toBe(3); // 2 | 8 | 2
    expect(packFamilies([8, 8], 5)).toBe(2);
  });

  it('no layout ever needs more batches than families, and never fewer than the rows allow', () => {
    let seed = 5;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let i = 0; i < 300; i++) {
      const batch = 1 + Math.floor(rnd() * 20);
      const sizes = Array.from(
        { length: Math.floor(rnd() * 25) },
        () => 1 + Math.floor(rnd() * 30),
      );
      const b = packFamilies(sizes, batch);
      const rows = sizes.reduce((a, c) => a + c, 0);
      expect(b).toBeLessThanOrEqual(sizes.length);
      expect(b).toBeGreaterThanOrEqual(Math.ceil(rows / Math.max(batch, ...sizes, 1)));
    }
  });
});

describe('evaluateCoordination (backup or restore may be running)', () => {
  it('is clear only when nothing is running and nothing is hidden', () => {
    expect(evaluateCoordination({ tools: 0, unreadable: 0 })).toBe('clear');
  });
  it('is busy when a pg_dump or pg_restore session is found', () => {
    expect(evaluateCoordination({ tools: 1, unreadable: 0 })).toBe('busy');
    expect(evaluateCoordination({ tools: 2, unreadable: 3 })).toBe('busy');
  });
  it('is unknown, never clear, when a session cannot be inspected', () => {
    expect(evaluateCoordination({ tools: 0, unreadable: 1 })).toBe('unknown');
  });
});

describe('nextBatchLimit: one batch, never more than what the run may still delete (S2)', () => {
  it('is the batch size while more than a batch is still allowed', () => {
    expect(nextBatchLimit(1000, 10_000, 0)).toBe(1000);
    expect(nextBatchLimit(1000, 10_000, 8_999)).toBe(1000);
  });

  it('shrinks to exactly what is left, so the total lands on the allowance and never above', () => {
    expect(nextBatchLimit(1000, 10_000, 9_000)).toBe(1000);
    expect(nextBatchLimit(1000, 10_000, 9_001)).toBe(999);
    expect(nextBatchLimit(1000, 2_500, 2_000)).toBe(500);
    expect(nextBatchLimit(1000, 2_500, 2_499)).toBe(1);
  });

  it('is zero once the allowance is used up (and never negative)', () => {
    expect(nextBatchLimit(1000, 10_000, 10_000)).toBe(0);
    expect(nextBatchLimit(1000, 10_000, 10_500)).toBe(0);
    expect(nextBatchLimit(1000, 0, 0)).toBe(0);
  });

  it('walking it to the end never exceeds the allowance or the batch size, for any allowance', () => {
    for (const allowed of [0, 1, 999, 1000, 1001, 2500, 5000, 9999, 10_000]) {
      let deleted = 0;
      let statements = 0;
      // Bounded: a broken function must fail this test, not hang it.
      for (let guard = 0; guard < 100; guard++) {
        const limit = nextBatchLimit(1000, allowed, deleted);
        if (limit === 0) break;
        expect(limit).toBeLessThanOrEqual(1000);
        deleted += limit; // the statement removes as many as it was allowed
        statements += 1;
      }
      expect(deleted).toBe(allowed);
      expect(statements).toBe(Math.ceil(allowed / 1000));
    }
  });

  it('honours a configured batch size and the run cap together', () => {
    expect(nextBatchLimit(5000, RETENTION_BOUNDS.maxRowsCeiling, 99_000)).toBe(1000);
    expect(nextBatchLimit(1, 10, 3)).toBe(1);
  });

  it('refuses nonsense instead of guessing', () => {
    expect(() => nextBatchLimit(0, 10, 0)).toThrow(RangeError);
    expect(() => nextBatchLimit(1.5, 10, 0)).toThrow(RangeError);
    expect(() => nextBatchLimit(1000, -1, 0)).toThrow(RangeError);
    expect(() => nextBatchLimit(1000, 10, -1)).toThrow(RangeError);
    expect(() => nextBatchLimit(1000, Number.NaN, 0)).toThrow(RangeError);
  });
});
