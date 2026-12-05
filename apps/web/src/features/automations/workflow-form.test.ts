import type { WorkflowDto } from '@worksync/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/lib/api';
import {
  emptyForm,
  fromWorkflow,
  moveItem,
  newAction,
  newCondition,
  serverFieldErrors,
  toCreateInput,
  toUpdateInput,
  validateForm,
  type WorkflowFormState,
} from './workflow-form';

const WS = '0190d0a0-0000-7000-8000-000000000001';
const USER = '0190d0a0-0000-7000-8000-000000000002';
const LABEL = '0190d0a0-0000-7000-8000-000000000003';

const valid = (over: Partial<WorkflowFormState> = {}): WorkflowFormState => {
  const f = emptyForm(WS);
  f.name = 'Auto triage';
  f.actions = [{ ...newAction('task.set_priority'), priority: 'HIGH' }];
  return { ...f, ...over };
};

describe('validateForm (uses the shared schema)', () => {
  it('accepts a complete form', () => {
    expect(validateForm(valid())).toEqual({});
  });

  it('asks for a name, with the problem on the name field', () => {
    const errors = validateForm(valid({ name: ' ' }));
    expect(Object.keys(errors)).toEqual(['name']);
  });

  it('puts each empty picker problem on its own step, in plain words', () => {
    const f = valid({
      actions: [
        newAction('task.set_status'),
        newAction('task.assign'),
        newAction('task.add_label'),
        newAction('task.set_priority'),
        newAction('task.add_comment'),
      ],
    });
    const errors = validateForm(f);
    expect(errors['actions.0.status']).toBe('Choose a status');
    expect(errors['actions.1.userId']).toBe('Choose a person');
    expect(errors['actions.2.labelId']).toBe('Choose a label');
    expect(errors['actions.3.priority']).toBe('Choose a priority');
    expect(errors['actions.4.text']).toMatch(/comment/i);
  });

  it('flags a condition with nothing chosen on that condition', () => {
    const f = valid({
      conditions: [newCondition('task.status_in'), newCondition('task.has_label')],
    });
    const errors = validateForm(f);
    expect(errors['conditions.0.statuses']).toBe('Choose at least one status');
    expect(errors['conditions.1.labelId']).toBe('Choose a label');
  });

  it('refuses a workflow with no actions, and one with too many', () => {
    expect(validateForm(valid({ actions: [] })).actions).toMatch(/at least one action/i);
    const many = Array.from({ length: 11 }, () => ({
      ...newAction('task.set_priority'),
      priority: 'LOW' as const,
    }));
    expect(Object.keys(validateForm(valid({ actions: many })))).toContain('actions');
  });

  it('refuses the same condition kind twice (the shared rule), but not two label conditions', () => {
    const dup = valid({
      conditions: [
        { ...newCondition('task.status_in'), statuses: ['TODO'] },
        { ...newCondition('task.status_in'), statuses: ['BACKLOG'] },
      ],
    });
    expect(validateForm(dup).conditions).toMatch(/once/);
    const labels = valid({
      conditions: [
        { ...newCondition('task.has_label'), labelId: LABEL },
        { ...newCondition('task.has_label'), labelId: '0190d0a0-0000-7000-8000-000000000004' },
      ],
    });
    expect(validateForm(labels)).toEqual({});
  });

  it('refuses a missing workspace', () => {
    expect(validateForm(valid({ workspaceId: '' })).workspaceId).toBeDefined();
  });
});

describe('what is sent', () => {
  it('a draft is a disabled workflow, a project-less one has a null project', () => {
    expect(toCreateInput(valid(), false)).toMatchObject({
      enabled: false,
      projectId: null,
      description: null,
    });
    expect(toCreateInput(valid(), true)).toMatchObject({ enabled: true });
  });

  it('leaves out trigger options that were not chosen', () => {
    const f = valid();
    f.trigger = {
      type: 'task.status_changed',
      from: '',
      to: 'COMPLETED',
      userId: 'ignored',
      repositoryId: '',
    };
    expect(
      JSON.parse(JSON.stringify((toCreateInput(f, false) as { trigger: unknown }).trigger)),
    ).toEqual({
      type: 'task.status_changed',
      to: 'COMPLETED',
    });
  });

  it('an update never carries the scope or the on/off switch', () => {
    const body = toUpdateInput(valid({ projectId: 'p1' }));
    expect(Object.keys(body).sort()).toEqual([
      'actions',
      'conditions',
      'description',
      'name',
      'trigger',
    ]);
  });

  it('trims the comment text', () => {
    const f = valid({ actions: [{ ...newAction('task.add_comment'), text: '  hi  ' }] });
    expect((toCreateInput(f, false) as { actions: { text: string }[] }).actions[0]!.text).toBe(
      'hi',
    );
  });
});

describe('opening a saved workflow', () => {
  it('turns it back into the same form values', () => {
    const w = {
      id: 'w',
      name: 'Flow',
      description: 'why',
      workspaceId: WS,
      projectId: null,
      enabled: false,
      schemaVersion: 1,
      version: 2,
      trigger: { type: 'task.assigned', userId: USER },
      conditions: [{ type: 'task.priority_in', priorities: ['HIGH'] }],
      actions: [
        { type: 'task.add_comment', text: 'hello' },
        { type: 'task.assign', userId: USER },
      ],
      createdById: USER,
      updatedById: null,
      createdAt: '',
      updatedAt: '',
      archivedAt: null,
    } as unknown as WorkflowDto;
    const f = fromWorkflow(w);
    expect(validateForm(f)).toEqual({});
    const body = toCreateInput(f, false) as Record<string, unknown>;
    expect(body).toMatchObject({
      name: 'Flow',
      trigger: { type: 'task.assigned', userId: USER },
      actions: w.actions,
    });
  });
});

describe('moveItem', () => {
  it('moves one place and keeps the rest', () => {
    expect(moveItem(['a', 'b', 'c'], 1, -1)).toEqual(['b', 'a', 'c']);
    expect(moveItem(['a', 'b', 'c'], 1, 1)).toEqual(['a', 'c', 'b']);
  });
  it('does nothing at the ends or out of range, and never changes the original', () => {
    const list = ['a', 'b'];
    expect(moveItem(list, 0, -1)).toEqual(['a', 'b']);
    expect(moveItem(list, 1, 1)).toEqual(['a', 'b']);
    expect(moveItem(list, 5, 1)).toEqual(['a', 'b']);
    moveItem(list, 0, 1);
    expect(list).toEqual(['a', 'b']);
  });
});

describe('serverFieldErrors', () => {
  it('maps the server’s path to a field', () => {
    const e = new ApiError(400, 'Problems', [
      { path: 'actions.1.userId', message: 'Not a member' } as never,
    ]);
    expect(serverFieldErrors(e)).toEqual({
      fields: { 'actions.1.userId': 'Not a member' },
      banner: null,
    });
  });
  it('uses a banner for errors without a field, and hides server internals', () => {
    expect(serverFieldErrors(new ApiError(409, 'The project is archived')).banner).toBe(
      'The project is archived',
    );
    expect(serverFieldErrors(new ApiError(500, 'stack trace here')).banner).toMatch(
      /server had a problem/,
    );
    expect(serverFieldErrors(new Error('boom')).banner).toBe(
      'Something went wrong. Please try again.',
    );
  });
});
