import {
  taskEventPayloadSchemaV1,
  WORKFLOW_TASK_EVENT_TYPES,
  WORKFLOW_TRIGGER_TYPES,
} from '@worksync/shared';

const id = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const base = {
  version: 1,
  organizationId: id(1),
  workspaceId: id(2),
  projectId: id(3),
  taskId: id(4),
  actor: { kind: 'user', userId: id(5) },
  chain: { depth: 0, ancestorWorkflowIds: [] },
};
const created = { ...base, event: 'task.created' };
const status = { ...base, event: 'task.status_changed', from: 'TODO', to: 'COMPLETED' };
const assigned = { ...base, event: 'task.assigned', userId: id(6) };
const ok = (v: unknown) => taskEventPayloadSchemaV1.safeParse(v).success;

describe('task event payload (v1)', () => {
  it('covers exactly the approved task triggers', () => {
    expect([...WORKFLOW_TASK_EVENT_TYPES]).toEqual([
      'task.created',
      'task.status_changed',
      'task.assigned',
      'github.pull_request.merged',
    ]);
    for (const t of WORKFLOW_TASK_EVENT_TYPES) expect(WORKFLOW_TRIGGER_TYPES).toContain(t);
  });

  it('accepts the task events', () => {
    expect(ok(created)).toBe(true);
    expect(ok(status)).toBe(true);
    expect(ok(assigned)).toBe(true);
  });

  it('accepts person, integration and workflow actors', () => {
    expect(ok({ ...created, actor: { kind: 'system', source: 'github' } })).toBe(true);
    expect(
      ok({
        ...created,
        actor: { kind: 'system', source: 'workflow', workflowId: id(7), executionId: id(8) },
        chain: { depth: 1, ancestorWorkflowIds: [id(7)] },
      }),
    ).toBe(true);
  });

  it('refuses an actor that is neither a person nor the system', () => {
    expect(ok({ ...created, actor: { kind: 'bot' } })).toBe(false);
    expect(ok({ ...created, actor: { kind: 'user' } })).toBe(false);
    expect(ok({ ...created, actor: { kind: 'user', userId: 'nope' } })).toBe(false);
    expect(ok({ ...created, actor: { kind: 'system', source: '' } })).toBe(false);
  });

  it('refuses extra fields, so free text can not slip in', () => {
    expect(ok({ ...created, title: 'Secret' })).toBe(false);
    expect(ok({ ...status, description: 'x' })).toBe(false);
    expect(ok({ ...created, actor: { kind: 'user', userId: id(5), email: 'a@b.c' } })).toBe(false);
  });

  it('needs every id, and valid ids', () => {
    for (const key of ['organizationId', 'workspaceId', 'projectId', 'taskId'] as const) {
      expect(ok({ ...created, [key]: undefined })).toBe(false);
      expect(ok({ ...created, [key]: 'not-a-uuid' })).toBe(false);
    }
  });

  it('only accepts real statuses and a person for task.assigned', () => {
    expect(ok({ ...status, to: 'DONE' })).toBe(false);
    expect(ok({ ...status, from: undefined })).toBe(false);
    expect(ok({ ...assigned, userId: undefined })).toBe(false);
    expect(ok({ ...created, event: 'task.deleted' })).toBe(false);
    expect(ok({ ...created, version: 2 })).toBe(false);
  });

  it('keeps the chain consistent with its depth', () => {
    expect(ok({ ...created, chain: { depth: 1, ancestorWorkflowIds: [] } })).toBe(false);
    expect(ok({ ...created, chain: { depth: 0, ancestorWorkflowIds: [id(7)] } })).toBe(false);
    expect(ok({ ...created, chain: { depth: -1, ancestorWorkflowIds: [] } })).toBe(false);
    expect(ok({ ...created, chain: { depth: 1, ancestorWorkflowIds: ['x'] } })).toBe(false);
    expect(ok({ ...created, chain: { depth: 1 } })).toBe(false);
    const four = [id(11), id(12), id(13), id(14)];
    expect(ok({ ...created, chain: { depth: 4, ancestorWorkflowIds: four } })).toBe(true);
    expect(ok({ ...created, chain: { depth: 5, ancestorWorkflowIds: [...four, id(15)] } })).toBe(
      false,
    );
  });
});
