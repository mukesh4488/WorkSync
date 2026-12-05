import { computeRisks, overallLevel, type RiskInput } from './ai-risk';

const none = { count: 0, keys: [] as string[] };
const base = (over: Partial<RiskInput> = {}): RiskInput => ({
  open: 20,
  overdue: none,
  blocked: none,
  unassigned: none,
  stalled: { ...none, days: 14 },
  dueSoon: { ...none, days: 7 },
  sprint: null,
  workflowFailures: { count: 0, days: 14 },
  ...over,
});
const only = (over: Partial<RiskInput>) => computeRisks(base(over));
const k = (n: number) => ({
  count: n,
  keys: Array.from({ length: Math.min(n, 5) }, (_, i) => `A-${i + 1}`),
});

describe('risk indicators', () => {
  it('a healthy project has none, and level NONE', () => {
    const r = computeRisks(base());
    expect(r).toEqual([]);
    expect(overallLevel(r)).toBe('NONE');
  });
  it('an empty project does not divide by zero', () => {
    expect(computeRisks(base({ open: 0, overdue: k(0) }))).toEqual([]);
  });

  it.each([
    [1, 20, 'LOW'], // 5%
    [2, 20, 'LOW'], // 10% -> medium share
    [3, 40, 'MEDIUM'], // count >= 3
    [6, 20, 'HIGH'], // 30%
    [10, 100, 'HIGH'], // count >= 10
  ])('overdue %i of %i open', (count, open, expected) => {
    const [i] = only({ open, overdue: k(count) });
    expect(i!.id).toBe('OVERDUE_TASKS');
    // 2 of 20 is exactly 10%: that is MEDIUM by the share rule
    expect(i!.severity).toBe(count === 2 ? 'MEDIUM' : expected);
    expect(i!.metrics.overdue).toBe(count);
    expect(i!.taskKeys.length).toBe(Math.min(count, 5));
  });

  it('blocked: share rules, and a fixed sentence built from the numbers', () => {
    const [low] = only({ blocked: k(1) });
    expect(low!.severity).toBe('LOW');
    expect(low!.detail).toBe('1 open task waits on unfinished work (5% of 20 open).');
    expect(only({ blocked: k(2) })[0]!.severity).toBe('MEDIUM');
    expect(only({ blocked: k(6) })[0]!.severity).toBe('HIGH');
  });

  it('unassigned needs at least 3 tasks and 20 percent', () => {
    expect(only({ unassigned: k(2) })).toEqual([]);
    expect(only({ open: 100, unassigned: k(10) })).toEqual([]); // 10%
    expect(only({ unassigned: k(4) })[0]!.severity).toBe('MEDIUM');
    expect(only({ unassigned: k(10) })[0]!.severity).toBe('HIGH');
  });

  it.each([
    ['stalled', 1, 'LOW'],
    ['stalled', 3, 'MEDIUM'],
    ['stalled', 6, 'HIGH'],
    ['dueSoon', 1, 'LOW'],
    ['dueSoon', 3, 'MEDIUM'],
    ['dueSoon', 6, 'HIGH'],
  ] as const)('%s with %i tasks is %s', (field, n, severity) => {
    const days = field === 'stalled' ? 14 : 7;
    const [i] = only({ [field]: { ...k(n), days } } as Partial<RiskInput>);
    expect(i!.severity).toBe(severity);
    expect(i!.metrics.days).toBe(days);
  });

  it('a sprint is behind only with enough tasks and a real gap between time and progress', () => {
    expect(only({ sprint: { planned: 2, done: 0, elapsedPercent: 90 } })).toEqual([]);
    expect(only({ sprint: { planned: 4, done: 2, elapsedPercent: 60 } })).toEqual([]); // gap 10
    const medium = only({ sprint: { planned: 4, done: 1, elapsedPercent: 50 } })[0]!; // 25% done
    expect(medium).toMatchObject({ id: 'SPRINT_BEHIND', severity: 'MEDIUM' });
    expect(medium.metrics).toEqual({ planned: 4, done: 1, elapsedPercent: 50, donePercent: 25 });
    expect(only({ sprint: { planned: 4, done: 0, elapsedPercent: 60 } })[0]!.severity).toBe('HIGH');
  });

  it.each([
    [1, 'LOW'],
    [3, 'MEDIUM'],
    [10, 'HIGH'],
  ] as const)('%i failed automation runs are %s', (count, severity) => {
    const [i] = only({ workflowFailures: { count, days: 14 } });
    expect(i).toMatchObject({ id: 'WORKFLOW_FAILURES', severity });
  });

  it('orders the most serious first and reports the highest level', () => {
    const r = computeRisks(
      base({ overdue: k(1), blocked: k(6), workflowFailures: { count: 3, days: 14 } }),
    );
    expect(r.map((i) => i.severity)).toEqual(['HIGH', 'MEDIUM', 'LOW']);
    expect(overallLevel(r)).toBe('HIGH');
    expect(overallLevel(r.slice(1))).toBe('MEDIUM');
    expect(overallLevel(r.slice(2))).toBe('LOW');
  });
});
