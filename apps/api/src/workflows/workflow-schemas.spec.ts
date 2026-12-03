import {
  canChainWorkflow,
  createWorkflowSchema,
  listWorkflowsQuerySchema,
  parseWorkflowDefinition,
  updateWorkflowSchema,
  workflowActionSchemaV1,
  workflowConditionSchemaV1,
  workflowCoversProject,
  workflowStepKey,
  workflowTriggerSchemaV1,
  WORKFLOW_ACTION_TYPES,
  WORKFLOW_CONDITION_TYPES,
  WORKFLOW_MAX_CHAIN_DEPTH,
  WORKFLOW_TRIGGER_TYPES,
} from '@worksync/shared';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const base = {
  name: 'Close finished work',
  workspaceId: id(1),
  trigger: { type: 'task.status_changed', to: 'COMPLETED' },
  actions: [{ type: 'task.set_priority', priority: 'LOW' }],
};
const create = (over: Record<string, unknown> = {}) =>
  createWorkflowSchema.safeParse({ ...base, ...over });
const messages = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.error?.issues.map((i) => i.message).join(' | ') ?? '';

describe('workflow definitions (version 1)', () => {
  describe('the closed lists', () => {
    it('contain exactly the approved v1 triggers, conditions and actions', () => {
      expect([...WORKFLOW_TRIGGER_TYPES]).toEqual([
        'task.created',
        'task.status_changed',
        'task.assigned',
        'github.pull_request.merged',
      ]);
      expect([...WORKFLOW_ACTION_TYPES]).toEqual([
        'task.set_status',
        'task.set_priority',
        'task.assign',
        'task.add_label',
        'task.add_comment',
      ]);
      expect([...WORKFLOW_CONDITION_TYPES]).toEqual([
        'task.status_in',
        'task.priority_in',
        'task.has_label',
        'task.is_unassigned',
      ]);
    });

    it.each([
      'http.request',
      'webhook.call',
      'email.send',
      'notification.send',
      'chat.post_message',
      'script.run',
      'code',
      'task.delete',
      'project.delete',
      'member.change_role',
    ])('refuses the unapproved action "%s"', (type) => {
      expect(workflowActionSchemaV1.safeParse({ type }).success).toBe(false);
      expect(
        workflowActionSchemaV1.safeParse({ type, url: 'https://evil.example', body: 'x' }).success,
      ).toBe(false);
    });

    it('refuses unknown triggers and conditions', () => {
      expect(workflowTriggerSchemaV1.safeParse({ type: 'cron.every_minute' }).success).toBe(false);
      expect(workflowTriggerSchemaV1.safeParse({ type: 'task.deleted' }).success).toBe(false);
      expect(
        workflowConditionSchemaV1.safeParse({ type: 'expression', code: '1==1' }).success,
      ).toBe(false);
    });
  });

  describe('triggers', () => {
    it.each([
      { type: 'task.created' },
      { type: 'task.status_changed' },
      { type: 'task.status_changed', from: 'IN_PROGRESS', to: 'COMPLETED' },
      { type: 'task.assigned' },
      { type: 'task.assigned', userId: id(2) },
      { type: 'github.pull_request.merged' },
      { type: 'github.pull_request.merged', repositoryId: id(3) },
    ])('accepts %j', (t) => expect(workflowTriggerSchemaV1.safeParse(t).success).toBe(true));

    it.each([
      { type: 'task.created', extra: 1 },
      { type: 'task.status_changed', to: 'DONE' },
      { type: 'task.assigned', userId: 'not-a-uuid' },
      { type: 'github.pull_request.merged', repositoryId: 'x' },
      { type: 'task.status_changed', from: 'TODO', code: 'x' },
    ])('refuses %j', (t) => expect(workflowTriggerSchemaV1.safeParse(t).success).toBe(false));
  });

  describe('conditions', () => {
    it('accepts the four kinds', () => {
      for (const c of [
        { type: 'task.status_in', statuses: ['TODO', 'IN_PROGRESS'] },
        { type: 'task.priority_in', priorities: ['HIGH'] },
        { type: 'task.has_label', labelId: id(4) },
        { type: 'task.is_unassigned' },
      ]) {
        expect(workflowConditionSchemaV1.safeParse(c).success).toBe(true);
      }
    });

    it('refuses empty, repeated or unknown values', () => {
      expect(
        workflowConditionSchemaV1.safeParse({ type: 'task.status_in', statuses: [] }).success,
      ).toBe(false);
      expect(
        workflowConditionSchemaV1.safeParse({ type: 'task.status_in', statuses: ['TODO', 'TODO'] })
          .success,
      ).toBe(false);
      expect(
        workflowConditionSchemaV1.safeParse({ type: 'task.priority_in', priorities: ['URGENT'] })
          .success,
      ).toBe(false);
      expect(
        workflowConditionSchemaV1.safeParse({ type: 'task.has_label', labelId: 'bug' }).success,
      ).toBe(false);
    });
  });

  describe('actions', () => {
    it('accepts the five approved actions', () => {
      for (const a of [
        { type: 'task.set_status', status: 'COMPLETED' },
        { type: 'task.set_priority', priority: 'CRITICAL' },
        { type: 'task.assign', userId: id(5) },
        { type: 'task.add_label', labelId: id(6) },
        { type: 'task.add_comment', text: 'Automatically closed.' },
      ]) {
        expect(workflowActionSchemaV1.safeParse(a).success).toBe(true);
      }
    });

    it('refuses extra keys that could smuggle in other targets', () => {
      expect(
        workflowActionSchemaV1.safeParse({ type: 'task.set_status', status: 'TODO', taskId: id(7) })
          .success,
      ).toBe(false);
      expect(
        workflowActionSchemaV1.safeParse({
          type: 'task.assign',
          userId: id(5),
          organizationId: id(9),
        }).success,
      ).toBe(false);
      expect(
        workflowActionSchemaV1.safeParse({ type: 'task.add_comment', text: 'hi', authorId: id(5) })
          .success,
      ).toBe(false);
    });

    it('refuses bad ids, values and statuses', () => {
      expect(
        workflowActionSchemaV1.safeParse({ type: 'task.set_status', status: 'DONE' }).success,
      ).toBe(false);
      expect(workflowActionSchemaV1.safeParse({ type: 'task.assign', userId: 'me' }).success).toBe(
        false,
      );
      expect(
        workflowActionSchemaV1.safeParse({ type: 'task.add_label', labelId: '' }).success,
      ).toBe(false);
    });

    it('limits comments to plain, non-empty, bounded text', () => {
      const text = (t: string) =>
        workflowActionSchemaV1.safeParse({ type: 'task.add_comment', text: t });
      expect(text('').success).toBe(false);
      expect(text('   ').success).toBe(false);
      expect(text('a'.repeat(2001)).success).toBe(false);
      expect(text('a'.repeat(2000)).success).toBe(true);
      expect(text('bad\u0000char').success).toBe(false);
      const trimmed = text('  hello  ');
      expect(trimmed.success && trimmed.data).toMatchObject({ text: 'hello' });
    });
  });

  describe('creating a workflow', () => {
    it('applies safe defaults: switched off, no conditions, workspace-level', () => {
      const r = create();
      expect(r.success).toBe(true);
      expect(r.data).toMatchObject({ enabled: false, conditions: [] });
      expect(r.data?.projectId).toBeUndefined();
    });

    it('takes an optional project, and null means workspace-level', () => {
      expect(create({ projectId: id(8) }).success).toBe(true);
      expect(create({ projectId: null }).success).toBe(true);
      expect(create({ projectId: 'abc' }).success).toBe(false);
      expect(create({ workspaceId: undefined }).success).toBe(false);
    });

    it('refuses names that are too short or too long, and unknown fields', () => {
      expect(create({ name: 'a' }).success).toBe(false);
      expect(create({ name: ' a ' }).success).toBe(false);
      expect(create({ name: 'x'.repeat(101) }).success).toBe(false);
      expect(create({ organizationId: id(9) }).success).toBe(false);
      expect(create({ createdById: id(9) }).success).toBe(false);
      expect(create({ version: 5 }).success).toBe(false);
    });

    it('needs 1 to 10 actions and at most 10 conditions', () => {
      expect(create({ actions: [] }).success).toBe(false);
      const many = Array.from({ length: 11 }, (_, i) => ({
        type: 'task.add_label',
        labelId: id(100 + i),
      }));
      expect(create({ actions: many }).success).toBe(false);
      expect(create({ actions: many.slice(0, 10) }).success).toBe(true);
      const conds = Array.from({ length: 11 }, (_, i) => ({
        type: 'task.has_label',
        labelId: id(200 + i),
      }));
      expect(create({ conditions: conds }).success).toBe(false);
      expect(create({ conditions: conds.slice(0, 10) }).success).toBe(true);
    });

    it('refuses contradictory or repeated actions', () => {
      const twice = [
        { type: 'task.set_status', status: 'TODO' },
        { type: 'task.set_status', status: 'COMPLETED' },
      ];
      expect(messages(create({ actions: twice }))).toMatch(/at most once/);
      expect(
        create({
          actions: [
            { type: 'task.set_priority', priority: 'LOW' },
            { type: 'task.set_priority', priority: 'HIGH' },
          ],
        }).success,
      ).toBe(false);
      const same = { type: 'task.assign', userId: id(5) };
      expect(messages(create({ actions: [same, same] }))).toMatch(/twice/);
    });

    it('stops comment floods', () => {
      const c = (t: string) => ({ type: 'task.add_comment', text: t });
      expect(create({ actions: [c('a'), c('b'), c('c')] }).success).toBe(true);
      expect(create({ actions: [c('a'), c('b'), c('c'), c('d')] }).success).toBe(false);
    });

    it('allows only one of each kind of condition, except "has label"', () => {
      const status = { type: 'task.status_in', statuses: ['TODO'] };
      expect(create({ conditions: [status, status] }).success).toBe(false);
      const l = (n: number) => ({ type: 'task.has_label', labelId: id(n) });
      expect(create({ conditions: [l(1), l(2)] }).success).toBe(true);
    });
  });

  describe('updating a workflow', () => {
    it('accepts the editable fields', () => {
      expect(updateWorkflowSchema.safeParse({ name: 'New name' }).success).toBe(true);
      expect(updateWorkflowSchema.safeParse({ enabled: true }).success).toBe(true);
      expect(updateWorkflowSchema.safeParse({ description: null }).success).toBe(true);
    });

    it('cannot move a workflow to another scope or organization', () => {
      for (const field of [
        { workspaceId: id(1) },
        { projectId: id(2) },
        { organizationId: id(3) },
      ]) {
        expect(updateWorkflowSchema.safeParse(field).success).toBe(false);
      }
    });

    it('refuses an empty change and an empty action list', () => {
      expect(updateWorkflowSchema.safeParse({}).success).toBe(false);
      expect(updateWorkflowSchema.safeParse({ actions: [] }).success).toBe(false);
    });
  });

  describe('reading a stored definition', () => {
    const good = {
      trigger: { type: 'task.created' },
      conditions: [],
      actions: [{ type: 'task.set_priority', priority: 'HIGH' }],
    };

    it('accepts a valid version 1 definition', () => {
      expect(parseWorkflowDefinition(1, good)).toMatchObject({ ok: true });
    });

    it('refuses an unknown version', () => {
      expect(parseWorkflowDefinition(2, good)).toEqual({
        ok: false,
        error: 'Unsupported workflow version 2',
      });
      expect(parseWorkflowDefinition(0, good).ok).toBe(false);
    });

    it('refuses a definition changed behind our back', () => {
      expect(
        parseWorkflowDefinition(1, {
          ...good,
          actions: [{ type: 'http.request', url: 'https://x' }],
        }).ok,
      ).toBe(false);
      expect(parseWorkflowDefinition(1, { ...good, extra: true }).ok).toBe(false);
      expect(parseWorkflowDefinition(1, null).ok).toBe(false);
      expect(parseWorkflowDefinition(1, 'text').ok).toBe(false);
      expect(parseWorkflowDefinition(1, { ...good, actions: [] }).ok).toBe(false);
    });
  });

  it('keeps list filters simple', () => {
    expect(listWorkflowsQuerySchema.safeParse({ enabled: 'true' }).success).toBe(true);
    expect(listWorkflowsQuerySchema.safeParse({ enabled: 'maybe' }).success).toBe(false);
    expect(listWorkflowsQuerySchema.safeParse({ projectId: 'x' }).success).toBe(false);
  });
});

describe('workflow scope rule', () => {
  const ws = id(1);
  it('a project-level workflow covers only its own project', () => {
    const scope = { workspaceId: ws, projectId: id(10) };
    expect(workflowCoversProject(scope, { id: id(10), workspaceId: ws })).toBe(true);
    expect(workflowCoversProject(scope, { id: id(11), workspaceId: ws })).toBe(false);
  });

  it('a workspace-level workflow covers every project of its workspace and nothing else', () => {
    const scope = { workspaceId: ws, projectId: null };
    expect(workflowCoversProject(scope, { id: id(10), workspaceId: ws })).toBe(true);
    expect(workflowCoversProject(scope, { id: id(11), workspaceId: ws })).toBe(true);
    expect(workflowCoversProject(scope, { id: id(12), workspaceId: id(2) })).toBe(false);
  });

  it('never covers a project of another workspace, even with a matching project id', () => {
    expect(
      workflowCoversProject(
        { workspaceId: ws, projectId: id(10) },
        { id: id(10), workspaceId: id(2) },
      ),
    ).toBe(false);
  });
});

describe('workflow chain rule', () => {
  it('allows a run caused by a person or an outside event', () => {
    expect(canChainWorkflow({ depth: 0, ancestorWorkflowIds: [] }, id(1))).toEqual({ ok: true });
  });

  it('allows chains up to the maximum depth and refuses the next level', () => {
    expect(WORKFLOW_MAX_CHAIN_DEPTH).toBe(3);
    expect(canChainWorkflow({ depth: 2, ancestorWorkflowIds: [id(1), id(2)] }, id(3))).toEqual({
      ok: true,
    });
    expect(
      canChainWorkflow({ depth: 3, ancestorWorkflowIds: [id(1), id(2), id(3)] }, id(4)),
    ).toEqual({
      ok: false,
      reason: 'too_deep',
    });
  });

  it('never lets a workflow run again inside its own chain', () => {
    expect(canChainWorkflow({ depth: 1, ancestorWorkflowIds: [id(1)] }, id(1))).toEqual({
      ok: false,
      reason: 'repeats',
    });
    expect(canChainWorkflow({ depth: 2, ancestorWorkflowIds: [id(1), id(2)] }, id(1))).toEqual({
      ok: false,
      reason: 'repeats',
    });
  });

  it('builds one idempotency key per run and step', () => {
    expect(workflowStepKey('abc', 2)).toBe('abc:2');
    expect(workflowStepKey('abc', 2)).not.toBe(workflowStepKey('abc', 3));
  });
});
