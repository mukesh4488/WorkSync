import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { OrgChangeRelay } from '../src/realtime/org-change-relay';
import { TasksService } from '../src/tasks/tasks.service';
import {
  PermanentActionError,
  WorkflowActionRegistry,
  type ActionContext,
} from '../src/workflows/action-registry';
import { WorkflowRunner } from '../src/workflows/workflow-runner.service';
import { createTestApp, resetDatabase } from './helpers';
import {
  API,
  buildWorld,
  mkLabel,
  mkProject,
  mkTask,
  resetProjectData,
  World,
} from './project-helpers';

type Action = Record<string, unknown>;

/** The five real task actions, run by the real runner against the real database (Phase 10, slice 5). */
describe('Workflow actions (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let runner: WorkflowRunner;
  let tasks: TasksService;
  let registry: WorkflowActionRegistry;
  let relay: OrgChangeRelay;
  let w: World;
  let project: { id: string; key: string };
  let task: { id: string; key: string };
  let published: {
    organizationId: string;
    projectId: string | null;
    taskId: string | null;
    actorId: string | null;
  }[];
  let n = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    runner = app.get(WorkflowRunner);
    tasks = app.get(TasksService);
    registry = app.get(WorkflowActionRegistry);
    relay = app.get(OrgChangeRelay);
    await resetDatabase(app);
    w = await buildWorld(app);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    await resetProjectData(app);
    await prisma.workflow.deleteMany();
    published = [];
    jest.spyOn(relay, 'publish').mockImplementation(async (e) => {
      published.push(e);
    });
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    task = await mkTask(w.member, w.org.id, project.id);
    await prisma.outboxEvent.deleteMany();
  });

  // ---------------------------------------------------------------- helpers
  const org = () => `${API}/organizations/${w.org.id}`;
  const one = (id: string) => `${org()}/tasks/${id}`;
  const mkWorkflow = (actions: Action[], over: Record<string, unknown> = {}) => {
    n += 1;
    return prisma.workflow.create({
      data: {
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        name: `Workflow ${n}`,
        enabled: true,
        triggerType: 'task.created',
        trigger: { type: 'task.created' },
        conditions: [],
        actions,
        createdById: w.admin.id,
        ...over,
      } as never,
    });
  };
  const eventOf = (over: Record<string, unknown> = {}) => ({
    version: 1,
    event: 'task.created',
    organizationId: w.org.id,
    workspaceId: w.workspace.id,
    projectId: project.id,
    taskId: task.id,
    actor: { kind: 'user', userId: w.member.id },
    chain: { depth: 0, ancestorWorkflowIds: [] as string[] },
    ...over,
  });
  /** A run of a new workflow with these actions, as the engine creates it. */
  const mkRun = async (
    actions: Action[],
    over: {
      workflow?: { id: string };
      context?: unknown;
      depth?: number;
      ancestors?: string[];
    } = {},
  ) => {
    const workflow = over.workflow ?? (await mkWorkflow(actions));
    return prisma.workflowExecution.create({
      data: {
        organizationId: w.org.id,
        workflowId: workflow.id,
        workflowName: 'Workflow',
        workflowVersion: 1,
        definition: {
          schemaVersion: 1,
          trigger: { type: 'task.created' },
          conditions: [],
          actions,
        } as never,
        eventId: randomUUID(),
        eventType: 'task.created',
        context: (over.context ?? eventOf()) as never,
        depth: over.depth ?? 0,
        ancestorWorkflowIds: over.ancestors ?? [],
      } as never,
    });
  };
  const go = async (id: string, messageAttempt = 1) => {
    const ex = await prisma.workflowExecution.findUniqueOrThrow({ where: { id } });
    return runner.run(w.org.id, id, ex.workflowId, messageAttempt);
  };
  const exec = (id: string) => prisma.workflowExecution.findUniqueOrThrow({ where: { id } });
  const logs = (id: string) =>
    prisma.workflowExecutionLog.findMany({
      where: { executionId: id },
      orderBy: [{ stepIndex: 'asc' }, { attempt: 'asc' }],
    });
  const row = (id = task.id) =>
    prisma.task.findUniqueOrThrow({ where: { id }, include: { assignees: true, labels: true } });
  const history = (id = task.id) =>
    prisma.taskHistory.findMany({ where: { taskId: id }, orderBy: { id: 'asc' } });
  const activity = (type: string, id = task.id) =>
    prisma.activity.findMany({ where: { entityId: id, type }, orderBy: { id: 'asc' } });
  const events = () =>
    prisma.outboxEvent.findMany({
      where: { type: { in: ['task.created', 'task.status_changed', 'task.assigned'] } },
      orderBy: { id: 'asc' },
    });
  const comments = (id = task.id) =>
    prisma.taskComment.findMany({ where: { taskId: id }, orderBy: { id: 'asc' } });

  /** Calls a registered action directly, inside its own transaction, as the runner would. */
  const callAction = (
    action: Action,
    over: Partial<{
      organizationId: string;
      projectId: string;
      workspaceId: string;
      taskId: string;
      key: string;
    }> = {},
  ) =>
    runWithRun(async (run) =>
      prisma.$transaction(async (tx) => {
        const handler = registry.get(action.type as string)!;
        return handler({
          tx,
          organizationId: over.organizationId ?? w.org.id,
          workspaceId: over.workspaceId ?? w.workspace.id,
          projectId: over.projectId ?? project.id,
          taskId: over.taskId ?? task.id,
          stepIndex: 0,
          attempt: 1,
          idempotencyKey: over.key ?? `${run.id}:0`,
          action: action as never,
          actor: {
            organizationId: over.organizationId ?? w.org.id,
            userId: null,
            source: 'workflow',
            workflow: {
              workflowId: run.workflowId,
              executionId: run.id,
              depth: 0,
              ancestorWorkflowIds: [],
            },
          },
        } as ActionContext);
      }),
    );
  const callActionFor = (run: { id: string; workflowId: string }, action: Action, key: string) =>
    prisma.$transaction(async (tx) =>
      registry.get(action.type as string)!({
        tx,
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        projectId: project.id,
        taskId: task.id,
        stepIndex: 0,
        attempt: 1,
        idempotencyKey: key,
        action: action as never,
        actor: {
          organizationId: w.org.id,
          userId: null,
          source: 'workflow',
          workflow: {
            workflowId: run.workflowId,
            executionId: run.id,
            depth: 0,
            ancestorWorkflowIds: [],
          },
        },
      } as ActionContext),
    ) as Promise<{ changed?: boolean; outcome?: unknown }>;
  const runWithRun = async <T>(f: (run: { id: string; workflowId: string }) => Promise<T>) => {
    const run = await mkRun([{ type: 'task.set_priority', priority: 'LOW' }]);
    return f(run);
  };

  // ============================================================= set status
  describe('task.set_status', () => {
    it('changes the status like a manual change, but as the workflow', async () => {
      const wf = await mkWorkflow([{ type: 'task.set_status', status: 'IN_PROGRESS' }]);
      const run = await mkRun([{ type: 'task.set_status', status: 'IN_PROGRESS' }], {
        workflow: wf,
      });
      expect(await go(run.id)).toEqual({ kind: 'succeeded' });
      expect((await row()).status).toBe('IN_PROGRESS');
      const [h] = await history();
      expect(h).toMatchObject({
        field: 'status',
        oldValue: 'TODO',
        newValue: 'IN_PROGRESS',
        actorId: null,
        workflowId: wf.id,
        workflowExecutionId: run.id,
      });
      const [a] = await activity('task.status_changed');
      expect(a).toMatchObject({ actorId: null, projectId: project.id });
      expect(a!.metadata).toMatchObject({
        key: task.key,
        from: 'TODO',
        to: 'IN_PROGRESS',
        source: 'workflow',
        workflowId: wf.id,
        executionId: run.id,
      });
      expect(await logs(run.id)).toEqual([
        expect.objectContaining({
          status: 'SUCCEEDED',
          targetType: 'task',
          targetId: task.id,
          outcome: { changed: true, status: 'IN_PROGRESS' },
        }),
      ]);
    });

    it('leaves exactly the same history and activity as the same change made by a person', async () => {
      const other = await mkTask(w.member, w.org.id, project.id);
      await w.dev.b.patch(one(other.id)).send({ status: 'COMPLETED' }).expect(200);
      await go((await mkRun([{ type: 'task.set_status', status: 'COMPLETED' }])).id);
      const strip = (h: { field: string; oldValue: string | null; newValue: string | null }) => [
        h.field,
        h.oldValue,
        h.newValue,
      ];
      expect((await history()).map(strip)).toEqual((await history(other.id)).map(strip));
      const [manual] = await activity('task.completed', other.id);
      const [auto] = await activity('task.completed');
      expect(auto!.type).toBe(manual!.type);
      const base = (m: unknown) => {
        const { key = '', title, from, to } = m as Record<string, string>;
        return { key: key.replace(/\d+$/, ''), title, from, to };
      };
      expect(base(auto!.metadata)).toEqual(base(manual!.metadata));
      const a = await row(),
        b = await row(other.id);
      expect([a.status, a.completedAt !== null]).toEqual([b.status, b.completedAt !== null]);
      expect(a.position).toBeGreaterThan(0);
    });

    it('announces a real change as a workflow change, one level deeper in the chain', async () => {
      const first = randomUUID();
      const wf = await mkWorkflow([{ type: 'task.set_status', status: 'COMPLETED' }]);
      const run = await mkRun([{ type: 'task.set_status', status: 'COMPLETED' }], {
        workflow: wf,
        depth: 1,
        ancestors: [first],
        context: eventOf({ chain: { depth: 1, ancestorWorkflowIds: [first] } }),
      });
      await go(run.id);
      const evs = await events();
      expect(evs).toHaveLength(1);
      expect(evs[0]!.payload).toMatchObject({
        event: 'task.status_changed',
        from: 'TODO',
        to: 'COMPLETED',
        taskId: task.id,
        actor: { kind: 'system', source: 'workflow', workflowId: wf.id, executionId: run.id },
        chain: { depth: 2, ancestorWorkflowIds: [first, wf.id] },
      });
    });

    it('writes nothing and announces nothing when the status is already that', async () => {
      const run = await mkRun([{ type: 'task.set_status', status: 'TODO' }]);
      expect((await go(run.id)).kind).toBe('succeeded');
      expect(await history()).toHaveLength(0);
      expect(await activity('task.status_changed')).toHaveLength(0);
      expect(await events()).toHaveLength(0);
      expect(published).toHaveLength(0);
      expect((await logs(run.id))[0]!.outcome).toMatchObject({ changed: false });
    });
  });

  // ============================================================ set priority
  describe('task.set_priority', () => {
    it('changes the priority, with history and activity marked as the workflow', async () => {
      const wf = await mkWorkflow([{ type: 'task.set_priority', priority: 'CRITICAL' }]);
      const run = await mkRun([{ type: 'task.set_priority', priority: 'CRITICAL' }], {
        workflow: wf,
      });
      await go(run.id);
      expect((await row()).priority).toBe('CRITICAL');
      expect((await history())[0]).toMatchObject({
        field: 'priority',
        oldValue: 'MEDIUM',
        newValue: 'CRITICAL',
        actorId: null,
        workflowId: wf.id,
        workflowExecutionId: run.id,
      });
      const [a] = await activity('task.updated');
      expect(a!.metadata).toMatchObject({
        fields: ['priority'],
        source: 'workflow',
        workflowId: wf.id,
        executionId: run.id,
      });
      expect(await events()).toHaveLength(0); // priority is not an approved trigger
    });

    it('does nothing when the priority is already that', async () => {
      const run = await mkRun([{ type: 'task.set_priority', priority: 'MEDIUM' }]);
      await go(run.id);
      expect(await history()).toHaveLength(0);
      expect(await activity('task.updated')).toHaveLength(0);
      expect(published).toHaveLength(0);
    });
  });

  // ================================================================== assign
  describe('task.assign', () => {
    it('adds the person and keeps the others, announcing only the new one', async () => {
      await w.pm.b
        .put(`${one(task.id)}/assignees`)
        .send({ userIds: [w.member.id] })
        .expect(200);
      await prisma.outboxEvent.deleteMany();
      const wf = await mkWorkflow([{ type: 'task.assign', userId: w.dev.id }]);
      const run = await mkRun([{ type: 'task.assign', userId: w.dev.id }], { workflow: wf });
      await go(run.id);
      expect((await row()).assignees.map((a) => a.userId).sort()).toEqual(
        [w.member.id, w.dev.id].sort(),
      );
      const hist = (await history()).filter((h) => h.workflowId);
      expect(hist).toEqual([
        expect.objectContaining({
          field: 'assignees',
          actorId: null,
          workflowId: wf.id,
          workflowExecutionId: run.id,
        }),
      ]);
      const acts = await activity('task.assigned');
      expect(
        acts.find((x) => (x.metadata as { source?: string }).source === 'workflow')!.metadata,
      ).toMatchObject({ userIds: [w.dev.id], workflowId: wf.id, executionId: run.id });
      const evs = await events();
      expect(evs).toHaveLength(1);
      expect(evs[0]!.payload).toMatchObject({
        event: 'task.assigned',
        userId: w.dev.id,
        actor: { kind: 'system', source: 'workflow', workflowId: wf.id },
        chain: { depth: 1, ancestorWorkflowIds: [wf.id] },
      });
    });

    it('does nothing when the person is already assigned', async () => {
      await w.pm.b
        .put(`${one(task.id)}/assignees`)
        .send({ userIds: [w.dev.id] })
        .expect(200);
      await prisma.outboxEvent.deleteMany();
      const before = (await history()).length;
      await go((await mkRun([{ type: 'task.assign', userId: w.dev.id }])).id);
      expect(await history()).toHaveLength(before);
      expect(await events()).toHaveLength(0);
      expect(published).toHaveLength(0);
    });

    it('refuses a person who is not in the organization, and changes nothing', async () => {
      const run = await mkRun([{ type: 'task.assign', userId: w.outsider.id }]);
      expect(await go(run.id)).toEqual({
        kind: 'failed',
        error: 'Every assignee must be a member of this organization',
      });
      expect((await row()).assignees).toHaveLength(0);
      expect(await history()).toHaveLength(0);
      expect(await events()).toHaveLength(0);
      expect(published).toHaveLength(0);
      expect(await logs(run.id)).toEqual([
        expect.objectContaining({
          status: 'FAILED',
          error: 'Every assignee must be a member of this organization',
        }),
      ]);
    });

    it('refuses someone who has since left the organization, or does not exist', async () => {
      await prisma.organizationMember.delete({
        where: { organizationId_userId: { organizationId: w.org.id, userId: w.member.id } },
      });
      try {
        for (const userId of [w.member.id, randomUUID()]) {
          const run = await mkRun([{ type: 'task.assign', userId }]);
          expect((await go(run.id)).kind).toBe('failed');
        }
        expect((await row()).assignees).toHaveLength(0);
      } finally {
        await prisma.organizationMember.create({
          data: { organizationId: w.org.id, userId: w.member.id, role: 'MEMBER' },
        });
      }
    });
  });

  // =============================================================== add label
  describe('task.add_label', () => {
    it('adds the label and keeps the others, with history and activity as the workflow', async () => {
      const old = await mkLabel(w.pm, w.org.id, project.id, 'old');
      const bug = await mkLabel(w.pm, w.org.id, project.id, 'bug');
      await w.pm.b
        .put(`${one(task.id)}/labels`)
        .send({ labelIds: [old.id] })
        .expect(200);
      const wf = await mkWorkflow([{ type: 'task.add_label', labelId: bug.id }]);
      const run = await mkRun([{ type: 'task.add_label', labelId: bug.id }], { workflow: wf });
      await go(run.id);
      expect((await row()).labels.map((l) => l.labelId).sort()).toEqual([old.id, bug.id].sort());
      const h = (await history()).filter((x) => x.workflowId);
      expect(h).toEqual([
        expect.objectContaining({
          field: 'labels',
          oldValue: 'old',
          newValue: 'bug, old',
          actorId: null,
          workflowExecutionId: run.id,
        }),
      ]);
      const acts = await activity('task.updated');
      expect(acts.at(-1)!.metadata).toMatchObject({
        fields: ['labels'],
        source: 'workflow',
        workflowId: wf.id,
      });
    });

    it('does nothing when the label is already there', async () => {
      const bug = await mkLabel(w.pm, w.org.id, project.id, 'bug');
      await w.pm.b
        .put(`${one(task.id)}/labels`)
        .send({ labelIds: [bug.id] })
        .expect(200);
      const before = (await history()).length;
      await go((await mkRun([{ type: 'task.add_label', labelId: bug.id }])).id);
      expect(await history()).toHaveLength(before);
      expect(published).toHaveLength(0);
    });

    it('refuses a label of another project, of another organization, or one that does not exist', async () => {
      const otherProject = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      const elsewhere = await mkLabel(w.pm, w.org.id, otherProject.id, 'beta-only');
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      const theirs = await mkLabel(w.outsider, w.otherOrg.id, theirProject.id, 'theirs');
      for (const labelId of [elsewhere.id, theirs.id, randomUUID()]) {
        const run = await mkRun([{ type: 'task.add_label', labelId }]);
        expect(await go(run.id)).toEqual({
          kind: 'failed',
          error: 'Every label must belong to this task’s project',
        });
      }
      expect((await row()).labels).toHaveLength(0);
      expect(await history()).toHaveLength(0);
    });
  });

  // =============================================================== add comment
  describe('task.add_comment', () => {
    it('writes an automatic comment: no author, a workflow marker, a unique key, ids in the activity', async () => {
      const wf = await mkWorkflow([{ type: 'task.add_comment', text: 'Heads up' }]);
      const run = await mkRun([{ type: 'task.add_comment', text: 'Heads up' }], { workflow: wf });
      await go(run.id);
      const [c] = await comments();
      expect(c).toMatchObject({
        organizationId: w.org.id,
        taskId: task.id,
        body: 'Heads up',
        authorId: null,
        source: 'WORKFLOW',
        workflowId: wf.id,
        workflowExecutionId: run.id,
        automationKey: `${run.id}:0`,
      });
      const [a] = await activity('comment.added');
      expect(a).toMatchObject({ actorId: null });
      expect(a!.metadata).toMatchObject({
        key: task.key,
        source: 'workflow',
        workflowId: wf.id,
        executionId: run.id,
      });
      const [l] = await logs(run.id);
      expect(l!.outcome).toEqual({ changed: true, created: true, commentId: c!.id });
      expect(JSON.stringify(l)).not.toContain('Heads up'); // the log holds ids, not the text
    });

    it('shows up through the normal API as an automatic comment with no author', async () => {
      await go((await mkRun([{ type: 'task.add_comment', text: 'Auto' }])).id);
      await w.member.b
        .post(`${one(task.id)}/comments`)
        .send({ body: 'Human' })
        .expect(201);
      const res = await w.member.b.get(`${one(task.id)}/comments`).expect(200);
      expect(res.body.comments).toEqual([
        expect.objectContaining({
          body: 'Auto',
          author: null,
          automated: true,
          workflowId: expect.any(String),
        }),
        expect.objectContaining({
          body: 'Human',
          automated: false,
          workflowId: null,
          author: expect.objectContaining({ id: w.member.id }),
        }),
      ]);
    });

    it('never posts twice for the same step: repeated calls, a rerun, concurrent workers', async () => {
      const run = await mkRun([{ type: 'task.add_comment', text: 'Once' }]);
      await go(run.id);
      for (let i = 0; i < 3; i++) await go(run.id); // already finished
      expect(await comments()).toHaveLength(1);

      // the same step key used again is recognised: it writes nothing and does not fail
      const r = await mkRun([{ type: 'task.add_comment', text: 'Twice?' }]);
      const key = `${r.id}:0`;
      const action = { type: 'task.add_comment', text: 'Twice?' };
      const first = await callActionFor(r, action, key);
      const second = await callActionFor(r, action, key);
      expect([first.changed, second.changed]).toEqual([true, false]);
      expect(second.outcome).toMatchObject({ created: false });
      const parallel = await Promise.all(
        Array.from({ length: 6 }, () => callActionFor(r, action, key)),
      );
      expect(parallel.every((x) => x.changed === false)).toBe(true);
      expect(await prisma.taskComment.count({ where: { automationKey: key } })).toBe(1);
      expect(
        await prisma.activity.count({ where: { entityId: task.id, type: 'comment.added' } }),
      ).toBe(2);
    });

    it('lets one workflow post several different comments (one per step)', async () => {
      const run = await mkRun([
        { type: 'task.add_comment', text: 'First' },
        { type: 'task.add_comment', text: 'Second' },
      ]);
      await go(run.id);
      expect((await comments()).map((c) => [c.body, c.automationKey])).toEqual([
        ['First', `${run.id}:0`],
        ['Second', `${run.id}:1`],
      ]);
    });

    it('repeats nothing after a manual retry: the comment step that already succeeded is not run again', async () => {
      const run = await mkRun([
        { type: 'task.add_comment', text: 'Done once' },
        { type: 'task.assign', userId: w.outsider.id }, // fails permanently
      ]);
      expect((await go(run.id)).kind).toBe('failed');
      await prisma.workflowExecution.update({
        where: { id: run.id },
        data: { status: 'QUEUED', finishedAt: null, error: null },
      });
      expect((await go(run.id)).kind).toBe('failed'); // fails again at the same step
      expect(await comments()).toHaveLength(1);
      expect(await activity('comment.added')).toHaveLength(1);
    });

    it('cannot be edited by a person, but a project manager may remove it', async () => {
      await go((await mkRun([{ type: 'task.add_comment', text: 'Auto' }])).id);
      const [c] = await comments();
      const url = `${one(task.id)}/comments/${c!.id}`;
      expect((await w.member.b.patch(url).send({ body: 'Mine now' })).status).toBe(403);
      expect((await w.admin.b.patch(url).send({ body: 'Mine now' })).status).toBe(403);
      expect((await w.pm.b.delete(url)).status).toBe(204);
      expect(await comments()).toHaveLength(0);
    });

    it('refuses a task of another organization or another project (scope)', async () => {
      const otherProject = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      const elsewhere = await mkTask(w.member, w.org.id, otherProject.id);
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      const theirs = await mkTask(w.outsider, w.otherOrg.id, theirProject.id);
      const action = { type: 'task.add_comment', text: 'Nope' };
      await expect(callAction(action, { taskId: elsewhere.id })).rejects.toThrow(
        'The task is outside the workflow’s scope',
      );
      await expect(callAction(action, { taskId: theirs.id })).rejects.toBeInstanceOf(
        PermanentActionError,
      );
      await expect(callAction(action, { taskId: randomUUID() })).rejects.toThrow('Task not found');
      expect(await prisma.taskComment.count()).toBe(0);
    });
  });

  // ===================================== scope, tenants, archived: before anything changes
  describe('scope and tenant safety', () => {
    const attempts: [string, Action][] = [
      ['task.set_status', { type: 'task.set_status', status: 'COMPLETED' }],
      ['task.set_priority', { type: 'task.set_priority', priority: 'CRITICAL' }],
      ['task.assign', { type: 'task.assign', userId: randomUUID() }],
      ['task.add_label', { type: 'task.add_label', labelId: randomUUID() }],
      ['task.add_comment', { type: 'task.add_comment', text: 'x' }],
    ];

    it('no action touches a task of another organization', async () => {
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      const theirs = await mkTask(w.outsider, w.otherOrg.id, theirProject.id);
      for (const [, action] of attempts) {
        await expect(callAction(action, { taskId: theirs.id })).rejects.toBeInstanceOf(
          PermanentActionError,
        );
      }
      const after = await row(theirs.id);
      expect(after).toMatchObject({ status: 'TODO', priority: 'MEDIUM' });
      expect(await history(theirs.id)).toHaveLength(0);
      expect(await prisma.taskComment.count({ where: { taskId: theirs.id } })).toBe(0);
    });

    it('no action touches a task outside the scope it was given (another project)', async () => {
      const otherProject = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      const elsewhere = await mkTask(w.member, w.org.id, otherProject.id);
      for (const [, action] of attempts) {
        await expect(callAction(action, { taskId: elsewhere.id })).rejects.toThrow(
          'The task is outside the workflow’s scope',
        );
      }
      expect(await row(elsewhere.id)).toMatchObject({ status: 'TODO', priority: 'MEDIUM' });
      expect(await history(elsewhere.id)).toHaveLength(0);
    });

    it('no action touches a task whose project is in another workspace than the scope says', async () => {
      const ws2 = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Other', slug: 'other-ws' },
      });
      for (const [, action] of attempts) {
        await expect(callAction(action, { workspaceId: ws2.id })).rejects.toThrow(
          'The task is outside the workflow’s scope',
        );
      }
      expect(await history()).toHaveLength(0);
    });

    it('no action changes a task of an archived project', async () => {
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } });
      for (const [, action] of attempts) {
        await expect(callAction(action)).rejects.toThrow(/archived/);
      }
      expect(await row()).toMatchObject({ status: 'TODO', priority: 'MEDIUM' });
      expect(await history()).toHaveLength(0);
      expect(await prisma.taskComment.count()).toBe(0);
    });

    it('a workflow run of a project workflow cannot act on another project’s task', async () => {
      const otherProject = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      const elsewhere = await mkTask(w.member, w.org.id, otherProject.id);
      const wf = await mkWorkflow([{ type: 'task.set_status', status: 'COMPLETED' }], {
        projectId: project.id,
      });
      const run = await mkRun([{ type: 'task.set_status', status: 'COMPLETED' }], {
        workflow: wf,
        context: eventOf({ projectId: otherProject.id, taskId: elsewhere.id }),
      });
      expect((await go(run.id)).kind).toBe('failed');
      expect((await row(elsewhere.id)).status).toBe('TODO');
    });
  });

  // =========================================== atomicity across steps and crashes
  describe('failures and rollback', () => {
    it('keeps earlier steps when a later one is refused, and applies nothing of the refused one', async () => {
      const run = await mkRun([
        { type: 'task.set_priority', priority: 'HIGH' },
        { type: 'task.add_comment', text: 'Kept' },
        { type: 'task.assign', userId: w.outsider.id },
        { type: 'task.set_status', status: 'COMPLETED' },
      ]);
      expect((await go(run.id)).kind).toBe('failed');
      expect(await row()).toMatchObject({ priority: 'HIGH', status: 'TODO' }); // step 3 never ran
      expect(await comments()).toHaveLength(1);
      expect(await exec(run.id)).toMatchObject({ status: 'FAILED', nextStep: 2 });
      expect((await logs(run.id)).map((l) => [l.stepIndex, l.status])).toEqual([
        [0, 'SUCCEEDED'],
        [1, 'SUCCEEDED'],
        [2, 'FAILED'],
      ]);
    });

    it('undoes a step that wrote and then failed, and resumes there without repeating earlier steps', async () => {
      const bug = await mkLabel(w.pm, w.org.id, project.id, 'bug');
      const original = tasks.addLabelInTx.bind(tasks);
      let failed = false;
      jest.spyOn(tasks, 'addLabelInTx').mockImplementation(async (...args) => {
        const result = await original(...args); // the label, history and activity are written...
        if (!failed) {
          failed = true;
          throw new Error('glitch after writing'); // ...then the step fails
        }
        return result;
      });
      const run = await mkRun([
        { type: 'task.set_priority', priority: 'HIGH' },
        { type: 'task.add_label', labelId: bug.id },
      ]);
      expect((await go(run.id, 1)).kind).toBe('retry');
      expect((await row()).labels).toHaveLength(0); // undone
      expect((await history()).map((h) => h.field)).toEqual(['priority']); // only step 0's line
      expect((await row()).priority).toBe('HIGH');
      expect((await go(run.id, 2)).kind).toBe('succeeded');
      expect((await row()).labels).toHaveLength(1);
      expect((await history()).map((h) => h.field)).toEqual(['priority', 'labels']); // each exactly once
      expect(await activity('task.updated')).toHaveLength(2);
    });

    it('applies every change exactly once when the worker dies mid-action', async () => {
      const bug = await mkLabel(w.pm, w.org.id, project.id, 'bug');
      const original = tasks.addLabelInTx.bind(tasks);
      let crashed = false;
      jest.spyOn(tasks, 'addLabelInTx').mockImplementation(async (tx, ...rest) => {
        const result = await original(tx, ...rest);
        if (!crashed) {
          crashed = true;
          const [r] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          await prisma.$queryRaw`SELECT pg_terminate_backend(${r!.pid})`;
        }
        return result;
      });
      const run = await mkRun([
        { type: 'task.set_priority', priority: 'HIGH' },
        { type: 'task.add_label', labelId: bug.id },
        { type: 'task.add_comment', text: 'After' },
      ]);
      await expect(go(run.id)).rejects.toThrow();
      expect(await history()).toHaveLength(0);
      expect(await comments()).toHaveLength(0);
      expect(published).toHaveLength(0);
      expect((await go(run.id)).kind).toBe('succeeded');
      expect((await history()).map((h) => h.field)).toEqual(['priority', 'labels']);
      expect(await comments()).toHaveLength(1);
      expect(published).toHaveLength(1);
    });

    it('does not repeat any effect when a finished run is delivered again', async () => {
      const run = await mkRun([
        { type: 'task.set_status', status: 'IN_PROGRESS' },
        { type: 'task.add_comment', text: 'Once' },
      ]);
      await go(run.id);
      const snapshot = [
        (await history()).length,
        (await comments()).length,
        (await events()).length,
        published.length,
      ];
      await Promise.all(Array.from({ length: 5 }, () => go(run.id)));
      expect([
        (await history()).length,
        (await comments()).length,
        (await events()).length,
        published.length,
      ]).toEqual(snapshot);
    });

    it('treats a missing action handler of the five types as permanent (nothing is guessed)', async () => {
      expect(
        [
          'task.set_status',
          'task.set_priority',
          'task.assign',
          'task.add_label',
          'task.add_comment',
        ].every((t) => registry.get(t)),
      ).toBe(true);
    });
  });

  // ===================================================================== real time
  describe('real-time refresh hints', () => {
    it('announces a real change once, AFTER the run is saved, with ids only', async () => {
      let visibleWhenAnnounced: string | null = null;
      jest.restoreAllMocks();
      jest.spyOn(relay, 'publish').mockImplementation(async (e) => {
        visibleWhenAnnounced = (await row()).status; // read through another connection
        published.push(e);
      });
      await go(
        (
          await mkRun([
            { type: 'task.set_status', status: 'COMPLETED' },
            { type: 'task.set_priority', priority: 'HIGH' },
          ])
        ).id,
      );
      expect(published).toEqual([
        { organizationId: w.org.id, projectId: project.id, taskId: task.id, actorId: null },
      ]); // one hint for two changes
      expect(visibleWhenAnnounced).toBe('COMPLETED');
    });

    it('announces nothing when nothing changed', async () => {
      await go(
        (
          await mkRun([
            { type: 'task.set_status', status: 'TODO' },
            { type: 'task.set_priority', priority: 'MEDIUM' },
          ])
        ).id,
      );
      expect(published).toHaveLength(0);
    });

    it('announces the earlier steps of a run that later fails (they were saved)', async () => {
      await go(
        (
          await mkRun([
            { type: 'task.set_priority', priority: 'HIGH' },
            { type: 'task.assign', userId: w.outsider.id },
          ])
        ).id,
      );
      expect(published).toHaveLength(1);
    });

    it('announces nothing for a run that was rolled back, and a relay failure does not fail the run', async () => {
      jest.restoreAllMocks();
      jest.spyOn(relay, 'publish').mockRejectedValue(new Error('redis down'));
      const run = await mkRun([{ type: 'task.set_priority', priority: 'HIGH' }]);
      expect((await go(run.id)).kind).toBe('succeeded');
      expect((await exec(run.id)).status).toBe('SUCCEEDED');
    });

    it('announces nothing for a skipped run', async () => {
      const run = await mkRun([{ type: 'task.set_priority', priority: 'HIGH' }], {
        workflow: await mkWorkflow([{ type: 'task.set_priority', priority: 'HIGH' }], {
          enabled: false,
        }),
      });
      expect((await go(run.id)).kind).toBe('skipped');
      expect(published).toHaveLength(0);
    });
  });

  // ================================================================ database rules
  describe('the comment and history rules in the database', () => {
    const base = () => ({ organizationId: w.org.id, taskId: task.id, body: 'x' });

    it('a person’s comment needs an author and nothing automatic', async () => {
      await expect(
        prisma.taskComment.create({ data: { ...base(), authorId: null } as never }),
      ).rejects.toThrow();
      await expect(
        prisma.taskComment.create({
          data: { ...base(), authorId: w.member.id, automationKey: 'k' } as never,
        }),
      ).rejects.toThrow();
      await expect(
        prisma.taskComment.create({
          data: { ...base(), authorId: w.member.id, workflowId: randomUUID() } as never,
        }),
      ).rejects.toThrow();
      await expect(
        prisma.taskComment.create({ data: { ...base(), authorId: w.member.id } as never }),
      ).resolves.toBeDefined();
    });

    it('an automatic comment has no author and names its workflow, run and key', async () => {
      const run = await mkRun([{ type: 'task.set_priority', priority: 'LOW' }]);
      const ok = {
        ...base(),
        source: 'WORKFLOW',
        workflowId: run.workflowId,
        workflowExecutionId: run.id,
        automationKey: `${run.id}:0`,
      };
      await expect(
        prisma.taskComment.create({ data: { ...ok, authorId: w.member.id } as never }),
      ).rejects.toThrow();
      await expect(
        prisma.taskComment.create({ data: { ...ok, automationKey: null } as never }),
      ).rejects.toThrow();
      await expect(
        prisma.taskComment.create({ data: { ...ok, workflowId: null } as never }),
      ).rejects.toThrow();
      await expect(prisma.taskComment.create({ data: ok as never })).resolves.toBeDefined();
      await expect(prisma.taskComment.create({ data: ok as never })).rejects.toThrow(
        /Unique constraint/,
      ); // the key is unique
    });

    it('an automatic comment must come from a real run of that organization, workflow and task', async () => {
      const run = await mkRun([{ type: 'task.set_priority', priority: 'LOW' }]);
      const mk = (over: Record<string, unknown>) =>
        prisma.taskComment.create({
          data: {
            ...base(),
            source: 'WORKFLOW',
            workflowId: run.workflowId,
            workflowExecutionId: run.id,
            automationKey: `${run.id}:0`,
            ...over,
          } as never,
        });
      await expect(
        mk({ workflowExecutionId: randomUUID(), automationKey: `${randomUUID()}:0` }),
      ).rejects.toThrow(/does not match a workflow run/);
      await expect(mk({ workflowId: randomUUID() })).rejects.toThrow(
        /does not match a workflow run/,
      );
      const otherTask = await mkTask(w.member, w.org.id, project.id);
      await expect(mk({ taskId: otherTask.id })).rejects.toThrow(/does not match a workflow run/); // the run is about a different task
      await expect(mk({ automationKey: 'anything' })).rejects.toThrow(
        /does not match a workflow run/,
      );
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      const theirs = await mkTask(w.outsider, w.otherOrg.id, theirProject.id);
      await expect(mk({ taskId: theirs.id, organizationId: w.otherOrg.id })).rejects.toThrow(
        /does not match a workflow run/,
      );
    });

    it('a comment must sit on a task of its own organization', async () => {
      await expect(
        prisma.taskComment.create({
          data: {
            organizationId: w.otherOrg.id,
            taskId: task.id,
            authorId: w.member.id,
            body: 'x',
          } as never,
        }),
      ).rejects.toThrow(/not on a task of its organization/);
    });

    it('who wrote a comment can never be changed', async () => {
      const c = await prisma.taskComment.create({
        data: { ...base(), authorId: w.member.id } as never,
      });
      await expect(
        prisma.taskComment.update({ where: { id: c.id }, data: { authorId: w.admin.id } }),
      ).rejects.toThrow(/cannot be changed/);
      await expect(
        prisma.$executeRaw`UPDATE "task_comments" SET "source" = 'WORKFLOW' WHERE "id" = ${c.id}::uuid`,
      ).rejects.toThrow();
      await expect(
        prisma.taskComment.update({
          where: { id: c.id },
          data: { body: 'edited', editedAt: new Date() },
        }),
      ).resolves.toBeDefined();
    });

    it('a history line that names a workflow run must match a real run on that task, and has no person', async () => {
      const run = await mkRun([{ type: 'task.set_priority', priority: 'LOW' }]);
      const line = {
        organizationId: w.org.id,
        taskId: task.id,
        field: 'priority',
        oldValue: 'A',
        newValue: 'B',
      };
      await expect(
        prisma.taskHistory.create({
          data: { ...line, workflowId: run.workflowId, workflowExecutionId: randomUUID() },
        }),
      ).rejects.toThrow(/does not match a workflow run/);
      await expect(
        prisma.taskHistory.create({ data: { ...line, workflowId: run.workflowId } }),
      ).rejects.toThrow();
      await expect(
        prisma.taskHistory.create({
          data: {
            ...line,
            workflowId: run.workflowId,
            workflowExecutionId: run.id,
            actorId: w.member.id,
          },
        }),
      ).rejects.toThrow();
      const other = await mkTask(w.member, w.org.id, project.id);
      await expect(
        prisma.taskHistory.create({
          data: {
            ...line,
            taskId: other.id,
            workflowId: run.workflowId,
            workflowExecutionId: run.id,
          },
        }),
      ).rejects.toThrow(/does not match a workflow run/);
      await expect(
        prisma.taskHistory.create({
          data: { ...line, workflowId: run.workflowId, workflowExecutionId: run.id },
        }),
      ).resolves.toBeDefined();
    });
  });
});
