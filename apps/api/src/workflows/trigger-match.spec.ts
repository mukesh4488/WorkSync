import type { TaskEventPayload, WorkflowTrigger } from '@worksync/shared';
import { triggerFitsEvent } from './trigger-match';

const id = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const base = {
  version: 1 as const,
  organizationId: id(1),
  workspaceId: id(2),
  projectId: id(3),
  taskId: id(4),
  actor: { kind: 'user' as const, userId: id(5) },
  chain: { depth: 0, ancestorWorkflowIds: [] },
};
const created: TaskEventPayload = { ...base, event: 'task.created' };
const status = (
  from: 'TODO' | 'IN_PROGRESS',
  to: 'IN_PROGRESS' | 'COMPLETED',
): TaskEventPayload => ({
  ...base,
  event: 'task.status_changed',
  from,
  to,
});
const assigned = (userId: string): TaskEventPayload => ({
  ...base,
  event: 'task.assigned',
  userId,
});
const fits = (t: WorkflowTrigger, e: TaskEventPayload) => triggerFitsEvent(t, e);

describe('triggerFitsEvent', () => {
  it('matches the same event type, and never a different one', () => {
    expect(fits({ type: 'task.created' }, created)).toBe(true);
    expect(fits({ type: 'task.created' }, status('TODO', 'COMPLETED'))).toBe(false);
    expect(fits({ type: 'task.status_changed' }, created)).toBe(false);
    expect(fits({ type: 'task.assigned' }, status('TODO', 'COMPLETED'))).toBe(false);
  });

  it('applies the from/to status options, each one only when given', () => {
    expect(fits({ type: 'task.status_changed' }, status('TODO', 'COMPLETED'))).toBe(true);
    expect(
      fits({ type: 'task.status_changed', to: 'COMPLETED' }, status('TODO', 'COMPLETED')),
    ).toBe(true);
    expect(
      fits({ type: 'task.status_changed', to: 'COMPLETED' }, status('TODO', 'IN_PROGRESS')),
    ).toBe(false);
    expect(
      fits({ type: 'task.status_changed', from: 'TODO' }, status('IN_PROGRESS', 'COMPLETED')),
    ).toBe(false);
    expect(
      fits(
        { type: 'task.status_changed', from: 'IN_PROGRESS', to: 'COMPLETED' },
        status('IN_PROGRESS', 'COMPLETED'),
      ),
    ).toBe(true);
    expect(
      fits(
        { type: 'task.status_changed', from: 'TODO', to: 'COMPLETED' },
        status('IN_PROGRESS', 'COMPLETED'),
      ),
    ).toBe(false);
  });

  it('applies the assigned-person option only when given', () => {
    expect(fits({ type: 'task.assigned' }, assigned(id(9)))).toBe(true);
    expect(fits({ type: 'task.assigned', userId: id(9) }, assigned(id(9)))).toBe(true);
    expect(fits({ type: 'task.assigned', userId: id(8) }, assigned(id(9)))).toBe(false);
  });

  it('never matches the GitHub trigger from a task event (it has its own source)', () => {
    expect(fits({ type: 'github.pull_request.merged' }, created)).toBe(false);
  });
});
