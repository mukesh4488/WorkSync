import type { SprintDto, TaskPriority, TaskStatus, TaskSummaryDto } from '@worksync/shared';
import { describe, expect, it } from 'vitest';
import {
  carryOverChoices,
  groupForSprintBoard,
  groupSprints,
  sortForSprintBoard,
  sprintTiming,
} from './sprint-logic';

const task = (
  id: string,
  projectKey: string,
  number: number,
  priority: TaskPriority,
  status: TaskStatus = 'TODO',
): TaskSummaryDto =>
  ({ id, key: `${projectKey}-${number}`, projectKey, number, priority, status }) as TaskSummaryDto;

const sprint = (over: Partial<SprintDto>): SprintDto =>
  ({
    id: 's',
    workspaceId: 'w1',
    name: 'S',
    status: 'PLANNED',
    startDate: '2026-12-07',
    endDate: '2026-12-20',
    ...over,
  }) as SprintDto;

describe('sprint board order', () => {
  it('puts the most urgent first, then groups by project and task number', () => {
    const sorted = sortForSprintBoard([
      task('a', 'API', 1, 'LOW'),
      task('b', 'API', 2, 'HIGH'),
      task('c', 'WEB', 1, 'HIGH'),
      task('d', 'WEB', 7, 'CRITICAL'),
      task('e', 'API', 3, 'HIGH'),
    ]);
    // CRITICAL beats everything even from a later project; ties group by project, then number
    expect(sorted.map((t) => t.id)).toEqual(['d', 'b', 'e', 'c', 'a']);
  });

  it('does not change the list it is given', () => {
    const list = [task('a', 'A', 2, 'LOW'), task('b', 'A', 1, 'LOW')];
    sortForSprintBoard(list);
    expect(list.map((t) => t.id)).toEqual(['a', 'b']);
  });

  it('keeps tasks of several projects together in one column per status', () => {
    const groups = groupForSprintBoard([
      task('a', 'WEB', 1, 'LOW', 'TODO'),
      task('b', 'API', 1, 'LOW', 'TODO'),
      task('c', 'API', 2, 'LOW', 'COMPLETED'),
    ]);
    expect(groups.TODO.map((t) => t.id)).toEqual(['b', 'a']);
    expect(groups.COMPLETED.map((t) => t.id)).toEqual(['c']);
    expect(groups.BACKLOG).toEqual([]);
    expect(Object.keys(groups)).toHaveLength(6);
  });
});

describe('sprint list', () => {
  it('groups by status, upcoming first and history newest first', () => {
    const g = groupSprints([
      sprint({ id: 'p2', startDate: '2026-12-21' }),
      sprint({ id: 'p1', startDate: '2026-12-07' }),
      sprint({ id: 'a', status: 'ACTIVE' }),
      sprint({ id: 'c1', status: 'COMPLETED', startDate: '2026-11-01' }),
      sprint({ id: 'c2', status: 'COMPLETED', startDate: '2026-11-15' }),
    ]);
    expect(g.ACTIVE.map((s) => s.id)).toEqual(['a']);
    expect(g.PLANNED.map((s) => s.id)).toEqual(['p1', 'p2']);
    expect(g.COMPLETED.map((s) => s.id)).toEqual(['c2', 'c1']);
  });
});

describe('sprintTiming', () => {
  const active = sprint({ status: 'ACTIVE', startDate: '2026-12-07', endDate: '2026-12-20' });
  it('counts days', () => {
    expect(sprintTiming(active, '2026-12-16')).toBe('4 days left');
    expect(sprintTiming(active, '2026-12-19')).toBe('1 day left');
    expect(sprintTiming(active, '2026-12-20')).toBe('Ends today');
    expect(sprintTiming(active, '2026-12-22')).toBe('2 days past the end date');
    expect(sprintTiming(sprint({ status: 'PLANNED' }), '2026-12-03')).toBe('Starts in 4 days');
    expect(sprintTiming(sprint({ status: 'COMPLETED' }), '2026-12-03')).toBe('Completed');
  });
});

describe('carry-over choices', () => {
  it('offers only other planned sprints of the same workspace', () => {
    const current = sprint({ id: 'now', status: 'ACTIVE' });
    const choices = carryOverChoices(
      [
        current,
        sprint({ id: 'later', startDate: '2026-12-28' }),
        sprint({ id: 'sooner', startDate: '2026-12-21' }),
        sprint({ id: 'other-ws', workspaceId: 'w2' }),
        sprint({ id: 'done', status: 'COMPLETED' }),
      ],
      current,
    );
    expect(choices.map((s) => s.id)).toEqual(['sooner', 'later']);
  });
});
