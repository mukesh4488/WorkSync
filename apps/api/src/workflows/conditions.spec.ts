import type { WorkflowCondition } from '@worksync/shared';
import { evaluateConditions, type TaskFacts } from './conditions';

const label = '019a0000-0000-7000-8000-000000000001';
const facts: TaskFacts = {
  status: 'IN_PROGRESS',
  priority: 'HIGH',
  labelIds: [label],
  assigneeCount: 0,
};
const run = (c: unknown[], f: Partial<TaskFacts> = {}) =>
  evaluateConditions(c as WorkflowCondition[], { ...facts, ...f });

describe('evaluateConditions', () => {
  it('passes with no conditions', () => {
    expect(run([])).toEqual({ ok: true });
  });

  it('checks status and priority lists', () => {
    expect(run([{ type: 'task.status_in', statuses: ['IN_PROGRESS', 'TODO'] }]).ok).toBe(true);
    expect(run([{ type: 'task.status_in', statuses: ['TODO'] }])).toEqual({
      ok: false,
      failed: 'task.status_in',
    });
    expect(run([{ type: 'task.priority_in', priorities: ['HIGH'] }]).ok).toBe(true);
    expect(run([{ type: 'task.priority_in', priorities: ['LOW'] }])).toEqual({
      ok: false,
      failed: 'task.priority_in',
    });
  });

  it('checks labels and assignment', () => {
    expect(run([{ type: 'task.has_label', labelId: label }]).ok).toBe(true);
    expect(
      run([{ type: 'task.has_label', labelId: '019a0000-0000-7000-8000-000000000002' }]).ok,
    ).toBe(false);
    expect(run([{ type: 'task.is_unassigned' }]).ok).toBe(true);
    expect(run([{ type: 'task.is_unassigned' }], { assigneeCount: 2 }).ok).toBe(false);
  });

  it('needs ALL conditions, and reports the first that fails', () => {
    const verdict = run([
      { type: 'task.status_in', statuses: ['IN_PROGRESS'] },
      { type: 'task.priority_in', priorities: ['LOW'] },
      { type: 'task.is_unassigned' },
    ]);
    expect(verdict).toEqual({ ok: false, failed: 'task.priority_in' });
  });

  it('never passes an unknown condition', () => {
    expect(run([{ type: 'task.something_else' }]).ok).toBe(false);
  });
});
