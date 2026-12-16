import {
  RetentionBusyError,
  RetentionLimitError,
  pruneCompletedOutboxBatch,
  type Transactional,
} from './outbox-prune';

/**
 * A stand-in transaction that records what runs, answers the shared-key try-lock with `lockAnswer`
 * and the DELETE with `removed`.
 */
function fake(removed: number, lockAnswer: unknown = [{ got: true }]) {
  const log: string[] = [];
  const params: unknown[][] = [];
  const lockParams: unknown[][] = [];
  const tx = {
    $executeRawUnsafe: jest.fn(async (sql: string) => {
      log.push(sql);
      return 0;
    }),
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      log.push(strings.join('?'));
      lockParams.push(values);
      return lockAnswer;
    }),
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      log.push(strings.join('?'));
      params.push(values);
      return removed;
    }),
  };
  let rolledBack = false;
  const db: Transactional = {
    $transaction: async (fn) => {
      try {
        return await fn(tx as never);
      } catch (error) {
        rolledBack = true; // what Prisma does when the callback throws
        throw error;
      }
    },
  };
  return { db, log, params, lockParams, wasRolledBack: () => rolledBack, tx };
}

const CUTOFF = new Date('2026-11-08T12:00:00.000Z');

describe('pruneCompletedOutboxBatch (unit, no database)', () => {
  it('bounds the transaction first, takes the shared key, then runs exactly one delete with the cutoff and the limit twice/once', async () => {
    const f = fake(3);
    await expect(pruneCompletedOutboxBatch(f.db, CUTOFF, 5)).resolves.toBe(3);
    expect(f.log).toHaveLength(4);
    expect(f.log[0]).toMatch(/^SET LOCAL statement_timeout/);
    expect(f.log[1]).toMatch(/^SET LOCAL lock_timeout/);
    expect(f.log[2]).toMatch(/pg_try_advisory_xact_lock\(hashtextextended\(\?::text, 0\)\)/);
    expect(f.lockParams).toEqual([['worksync:maintenance']]);
    expect(f.log[3]).toMatch(/DELETE FROM "outbox_events"/);
    expect(f.params).toEqual([[CUTOFF, 5, CUTOFF]]); // cutoff (selection), limit, cutoff (delete)
    expect(f.wasRolledBack()).toBe(false);
  });

  it.each([
    ['false', [{ got: false }]],
    ['an empty answer', []],
    ['a row without the column', [{}]],
    ['a truthy non-boolean', [{ got: 't' }]],
  ])(
    'deletes nothing, rolls back and says so when the shared key is not granted (%s)',
    async (_name, answer) => {
      const f = fake(3, answer);
      const error = await pruneCompletedOutboxBatch(f.db, CUTOFF, 5).catch((e) => e);
      expect(error).toBeInstanceOf(RetentionBusyError);
      expect(error).toMatchObject({ name: 'RetentionBusyError' });
      expect(f.wasRolledBack()).toBe(true);
      expect(f.tx.$executeRaw).not.toHaveBeenCalled(); // no DELETE was even issued
      expect(f.log.some((s) => /DELETE/.test(s))).toBe(false);
    },
  );

  it('returns exactly what the statement reported, up to and including the limit', async () => {
    await expect(pruneCompletedOutboxBatch(fake(0).db, CUTOFF, 5)).resolves.toBe(0);
    await expect(pruneCompletedOutboxBatch(fake(5).db, CUTOFF, 5)).resolves.toBe(5);
  });

  it('rolls back and throws when the statement reports more rows than its limit', async () => {
    const f = fake(6);
    const error = await pruneCompletedOutboxBatch(f.db, CUTOFF, 5).catch((e) => e);
    expect(error).toBeInstanceOf(RetentionLimitError);
    expect(error).toMatchObject({ limit: 5, removed: 6, name: 'RetentionLimitError' });
    expect(f.wasRolledBack()).toBe(true);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses limit %p before touching the database',
    async (limit) => {
      const f = fake(0);
      await expect(pruneCompletedOutboxBatch(f.db, CUTOFF, limit)).rejects.toThrow(RangeError);
      expect(f.log).toHaveLength(0);
    },
  );

  it('refuses an invalid cutoff before touching the database', async () => {
    const f = fake(0);
    await expect(pruneCompletedOutboxBatch(f.db, new Date('nope'), 5)).rejects.toThrow(RangeError);
    expect(f.log).toHaveLength(0);
  });

  it('never reads the clock itself: the cutoff it is given is the one it uses', async () => {
    const now = jest.spyOn(Date, 'now');
    const f = fake(1);
    await pruneCompletedOutboxBatch(f.db, CUTOFF, 1);
    expect(f.params[0]?.[0]).toBe(CUTOFF);
    now.mockRestore();
  });
});
