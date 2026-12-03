import type { TaskStatus, TaskSummaryDto } from '@worksync/shared';
import { describe, expect, it } from 'vitest';
import { COLUMN_PREFIX, computeDrop, groupByStatus } from './board-logic';

let n = 0;
const task = (id: string, status: TaskStatus, position: number): TaskSummaryDto => ({
  id,
  key: `PT-${++n}`,
  number: n,
  projectId: 'p',
  projectKey: 'PT',
  projectName: 'Platform',
  title: id,
  status,
  priority: 'MEDIUM',
  dueDate: null,
  completedAt: null,
  estimate: null,
  sprint: null,
  position,
  parentTaskId: null,
  assignees: [],
  labels: [],
  subtaskCount: 0,
  subtasksCompleted: 0,
  commentCount: 0,
  attachmentCount: 0,
  blocked: false,
  createdAt: '',
  updatedAt: '',
});

const tasks = [
  task('a', 'TODO', 1000),
  task('b', 'TODO', 2000),
  task('c', 'TODO', 3000),
  task('x', 'IN_PROGRESS', 1000),
  task('y', 'IN_PROGRESS', 2000),
];

describe('groupByStatus', () => {
  it('puts every task in its column, ordered by position', () => {
    const shuffled = [tasks[2]!, tasks[0]!, tasks[1]!, tasks[4]!, tasks[3]!];
    const columns = groupByStatus(shuffled);
    expect(columns.TODO.map((t) => t.id)).toEqual(['a', 'b', 'c']);
    expect(columns.IN_PROGRESS.map((t) => t.id)).toEqual(['x', 'y']);
    expect(columns.COMPLETED).toEqual([]);
  });
});

describe('computeDrop', () => {
  it('dragging a card DOWN onto another places it after that card', () => {
    expect(computeDrop(tasks, 'a', 'b')).toEqual({
      status: 'TODO',
      afterTaskId: 'b',
      localPosition: 2500,
    });
    expect(computeDrop(tasks, 'a', 'c')).toEqual({
      status: 'TODO',
      afterTaskId: 'c',
      localPosition: 4000,
    });
  });

  it('dragging a card UP onto another places it before that card', () => {
    expect(computeDrop(tasks, 'c', 'b')).toEqual({
      status: 'TODO',
      beforeTaskId: 'b',
      localPosition: 1500,
    });
    expect(computeDrop(tasks, 'c', 'a')).toEqual({
      status: 'TODO',
      beforeTaskId: 'a',
      localPosition: 0,
    });
  });

  it('dropping a card from another column onto a card puts it before that card', () => {
    expect(computeDrop(tasks, 'x', 'b')).toEqual({
      status: 'TODO',
      beforeTaskId: 'b',
      localPosition: 1500,
    });
    expect(computeDrop(tasks, 'x', 'a')).toEqual({
      status: 'TODO',
      beforeTaskId: 'a',
      localPosition: 0,
    });
  });

  it('dropping on a column area puts the card at the bottom of it', () => {
    expect(computeDrop(tasks, 'x', `${COLUMN_PREFIX}TODO`)).toEqual({
      status: 'TODO',
      afterTaskId: 'c',
      localPosition: 4000,
    });
  });

  it('dropping into an empty column works', () => {
    expect(computeDrop(tasks, 'a', `${COLUMN_PREFIX}COMPLETED`)).toEqual({
      status: 'COMPLETED',
      afterTaskId: undefined,
      localPosition: 1000,
    });
  });

  it('returns null when nothing would change', () => {
    expect(computeDrop(tasks, 'a', 'a')).toBeNull(); // dropped on itself
    expect(computeDrop(tasks, 'c', `${COLUMN_PREFIX}TODO`)).toBeNull(); // already last
    expect(computeDrop(tasks, 'zzz', 'a')).toBeNull(); // unknown card
    expect(computeDrop(tasks, 'a', 'zzz')).toBeNull();
    expect(computeDrop(tasks, 'a', `${COLUMN_PREFIX}NOPE`)).toBeNull();
  });
});
