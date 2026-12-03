import type { TaskStatus } from '@worksync/shared';
import { buildBurndown, statusAt, type BurndownInput } from './burndown';

const at = (s: string) => new Date(`${s}Z`);
const task = (estimate: number | null, status: TaskStatus) => ({ estimate, status });

function input(over: Partial<BurndownInput>): BurndownInput {
  return {
    startDate: '2026-12-07',
    endDate: '2026-12-11',
    asOf: '2026-12-11',
    unit: 'points',
    events: [],
    tasks: new Map(),
    statusChanges: new Map(),
    ...over,
  };
}

describe('statusAt', () => {
  const changes = [
    { at: at('2026-12-08T10:00:00'), from: 'TODO', to: 'IN_PROGRESS' },
    { at: at('2026-12-09T10:00:00'), from: 'IN_PROGRESS', to: 'COMPLETED' },
  ];
  it('replays history', () => {
    const t = (s: string) => at(s).getTime();
    expect(statusAt('COMPLETED', changes, t('2026-12-07T00:00:00'))).toBe('TODO');
    expect(statusAt('COMPLETED', changes, t('2026-12-08T12:00:00'))).toBe('IN_PROGRESS');
    expect(statusAt('COMPLETED', changes, t('2026-12-20T00:00:00'))).toBe('COMPLETED');
  });
  it('uses the current status when nothing ever changed', () => {
    expect(statusAt('TODO', undefined, 0)).toBe('TODO');
    expect(statusAt('TODO', [], 0)).toBe('TODO');
  });
});

describe('buildBurndown', () => {
  const add = (taskId: string, when: string) => ({
    type: 'TASK_ADDED' as const,
    taskId,
    at: at(when),
  });
  const rm = (taskId: string, when: string) => ({
    type: 'TASK_REMOVED' as const,
    taskId,
    at: at(when),
  });

  it('burns down points as tasks complete, with an even ideal line', () => {
    const points = buildBurndown(
      input({
        events: [add('a', '2026-12-01T09:00:00'), add('b', '2026-12-01T09:00:00')],
        tasks: new Map([
          ['a', task(3, 'COMPLETED')],
          ['b', task(5, 'TODO')],
        ]),
        statusChanges: new Map([
          ['a', [{ at: at('2026-12-09T10:00:00'), from: 'TODO', to: 'COMPLETED' }]],
        ]),
      }),
    );
    expect(points.map((p) => p.remaining)).toEqual([8, 8, 5, 5, 5]);
    expect(points.map((p) => p.scope)).toEqual([8, 8, 8, 8, 8]);
    expect(points.map((p) => p.ideal)).toEqual([8, 6, 4, 2, 0]);
    expect(points[0]!.date).toBe('2026-12-07');
  });

  it('shows scope growing when a task is added mid-sprint, and shrinking when removed', () => {
    const points = buildBurndown(
      input({
        events: [
          add('a', '2026-12-01T09:00:00'),
          add('b', '2026-12-08T13:00:00'),
          rm('a', '2026-12-10T08:00:00'),
        ],
        tasks: new Map([
          ['a', task(2, 'TODO')],
          ['b', task(4, 'TODO')],
        ]),
      }),
    );
    expect(points.map((p) => p.scope)).toEqual([2, 6, 6, 4, 4]);
    expect(points.map((p) => p.remaining)).toEqual([2, 6, 6, 4, 4]);
  });

  it('counts tasks when nothing is estimated, and treats unestimated tasks as 0 points', () => {
    const tasks = new Map([
      ['a', task(null, 'TODO')],
      ['b', task(null, 'TODO')],
    ]);
    const events = [add('a', '2026-12-01T00:00:00'), add('b', '2026-12-01T00:00:00')];
    expect(buildBurndown(input({ unit: 'tasks', events, tasks }))[0]).toMatchObject({
      remaining: 2,
      scope: 2,
    });
    expect(buildBurndown(input({ unit: 'points', events, tasks }))[0]).toMatchObject({
      remaining: 0,
      scope: 0,
    });
  });

  it('leaves cancelled work out of scope, and a reopened task comes back', () => {
    const points = buildBurndown(
      input({
        events: [add('a', '2026-12-01T00:00:00'), add('b', '2026-12-01T00:00:00')],
        tasks: new Map([
          ['a', task(1, 'TODO')],
          ['b', task(1, 'CANCELLED')],
        ]),
        statusChanges: new Map([
          [
            'a',
            [
              { at: at('2026-12-08T09:00:00'), from: 'TODO', to: 'COMPLETED' },
              { at: at('2026-12-10T09:00:00'), from: 'COMPLETED', to: 'TODO' },
            ],
          ],
          ['b', [{ at: at('2026-12-09T09:00:00'), from: 'TODO', to: 'CANCELLED' }]],
        ]),
      }),
    );
    expect(points.map((p) => p.scope)).toEqual([2, 2, 1, 1, 1]);
    expect(points.map((p) => p.remaining)).toEqual([2, 1, 0, 1, 1]);
  });

  it('gives future days only the ideal line, and skips tasks that were deleted', () => {
    const points = buildBurndown(
      input({
        asOf: '2026-12-08',
        events: [add('a', '2026-12-01T00:00:00'), add('gone', '2026-12-01T00:00:00')],
        tasks: new Map([['a', task(4, 'TODO')]]),
      }),
    );
    expect(points.map((p) => p.remaining)).toEqual([4, 4, null, null, null]);
    expect(points.map((p) => p.scope)).toEqual([4, 4, null, null, null]);
    expect(points[4]!.ideal).toBe(0);
  });

  it('handles a one-day sprint and an empty sprint', () => {
    expect(buildBurndown(input({ startDate: '2026-12-07', endDate: '2026-12-07' }))).toEqual([
      { date: '2026-12-07', remaining: 0, ideal: 0, scope: 0 },
    ]);
    expect(buildBurndown(input({ endDate: '2026-12-01' }))).toEqual([]);
  });
});
