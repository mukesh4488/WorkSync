import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { PrismaService } from '../src/prisma/prisma.service';
import type { OutboxMessage } from '../src/queue/outbox-handlers';
import { QueueConfig } from '../src/queue/queue.config';
import {
  PermanentActionError,
  WorkflowActionRegistry,
  type ActionContext,
} from '../src/workflows/action-registry';
import { WorkflowRecovery } from '../src/workflows/workflow-recovery.service';
import { WorkflowRunner } from '../src/workflows/workflow-runner.service';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, mkLabel, mkProject, mkTask, resetProjectData, World } from './project-helpers';

type Hook = (c: ActionContext) => Promise<void> | void;
const FAKE_TYPES = ['task.set_priority', 'task.add_comment', 'task.assign'] as const;

/** Running one execution: conditions, ordered steps, logs, locking, retries (Phase 10, slice 4). */
describe('Workflow runner (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let runner: WorkflowRunner;
  let registry: WorkflowActionRegistry;
  let config: QueueConfig;
  let w: World;
  let project: { id: string };
  let task: { id: string };
  let n = 0;
  let calls: { type: string; step: number; attempt: number; key: string }[];
  let hook: Hook | null;
  let originals: [string, ReturnType<WorkflowActionRegistry['get']>][];

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    runner = app.get(WorkflowRunner);
    registry = app.get(WorkflowActionRegistry);
    config = app.get(QueueConfig);
    await resetDatabase(app);
    w = await buildWorld(app);
    // Swap the real task actions for stand-ins that only record calls (the real ones are tested in
    // workflow-actions.e2e-spec.ts).
    originals = FAKE_TYPES.map((t) => [t, registry.get(t)]);
    for (const type of FAKE_TYPES) registry.unregister(type);
    // Stand-in actions. Each one changes the task, so a test
    // can see whether a step's change was kept, undone or applied twice: estimate counts the steps.
    for (const type of FAKE_TYPES) {
      registry.register(type, async (c) => {
        calls.push({ type, step: c.stepIndex, attempt: c.attempt, key: c.idempotencyKey });
        await c.tx.task.update({ where: { id: c.taskId }, data: { estimate: { increment: 1 } } });
        await hook?.(c);
        return { targetType: 'task', targetId: c.taskId, outcome: { changed: true } };
      });
    }
  });
  afterAll(async () => {
    for (const [type, handler] of originals) {
      registry.unregister(type as (typeof FAKE_TYPES)[number]);
      registry.register(type as (typeof FAKE_TYPES)[number], handler!);
    }
    await app.close();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.workflow.deleteMany();
    await prisma.outboxEvent.deleteMany();
    calls = [];
    hook = null;
    config.attempts = 5;
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    task = await mkTask(w.member, w.org.id, project.id, { estimate: 0 });
    await prisma.outboxEvent.deleteMany();
  });

  const actions = [
    { type: 'task.set_priority', priority: 'HIGH' },
    { type: 'task.add_comment', text: 'Hello' },
    { type: 'task.assign', userId: randomUUID() },
  ];
  const mkWorkflow = (over: Record<string, unknown> = {}) => {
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
    chain: { depth: 0, ancestorWorkflowIds: [] },
    ...over,
  });
  /** An execution as slice 3 creates it. */
  const mkExec = async (
    over: {
      workflow?: { id: string };
      definition?: Record<string, unknown>;
      context?: unknown;
      status?: string;
      nextStep?: number;
      attempts?: number;
      depth?: number;
      ancestors?: string[];
      finishedAt?: Date | null;
      error?: string | null;
      createdAt?: Date;
    } = {},
  ) => {
    const workflow = over.workflow ?? (await mkWorkflow());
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
          ...over.definition,
        } as never,
        eventId: randomUUID(),
        eventType: 'task.created',
        context: (over.context ?? eventOf()) as never,
        status: (over.status ?? 'QUEUED') as never,
        nextStep: over.nextStep ?? 0,
        attempts: over.attempts ?? 0,
        depth: over.depth ?? 0,
        ancestorWorkflowIds: over.ancestors ?? [],
        finishedAt: over.finishedAt,
        error: over.error,
        createdAt: over.createdAt,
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
  const estimate = async () =>
    (await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).estimate;

  describe('a normal run', () => {
    it('performs the actions in order and logs each one', async () => {
      const ex = await mkExec();
      expect(await go(ex.id)).toEqual({ kind: 'succeeded' });
      expect(calls.map((c) => [c.type, c.step, c.attempt])).toEqual([
        ['task.set_priority', 0, 1],
        ['task.add_comment', 1, 1],
        ['task.assign', 2, 1],
      ]);
      const done = await exec(ex.id);
      expect(done).toMatchObject({ status: 'SUCCEEDED', nextStep: 3, attempts: 1, error: null });
      expect(done.startedAt).not.toBeNull();
      expect(done.finishedAt).not.toBeNull();
      expect(await estimate()).toBe(3); // each step's change was kept
      const rows = await logs(ex.id);
      expect(rows.map((l) => [l.stepIndex, l.attempt, l.status, l.actionType])).toEqual([
        [0, 1, 'SUCCEEDED', 'task.set_priority'],
        [1, 1, 'SUCCEEDED', 'task.add_comment'],
        [2, 1, 'SUCCEEDED', 'task.assign'],
      ]);
      expect(rows[0]).toMatchObject({
        organizationId: w.org.id,
        targetType: 'task',
        targetId: task.id,
        outcome: { changed: true },
        error: null,
        idempotencyKey: `${ex.id}:0`,
      });
    });

    it('gives every action a stable key and the workflow (not a person) as the actor', async () => {
      const parent = randomUUID();
      const wf = await mkWorkflow();
      const ex = await mkExec({
        workflow: wf,
        depth: 1,
        ancestors: [parent],
        context: eventOf({ chain: { depth: 1, ancestorWorkflowIds: [parent] } }),
      });
      let seen: ActionContext | null = null;
      hook = (c) => {
        if (c.stepIndex === 1) seen = c;
      };
      await go(ex.id);
      expect(calls.map((c) => c.key)).toEqual([`${ex.id}:0`, `${ex.id}:1`, `${ex.id}:2`]);
      expect(seen).toMatchObject({
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        projectId: project.id,
        taskId: task.id,
        actor: {
          organizationId: w.org.id,
          userId: null,
          source: 'workflow',
          workflow: {
            workflowId: wf.id,
            executionId: ex.id,
            depth: 1,
            ancestorWorkflowIds: [parent],
          },
        },
      });
    });

    it('keeps log outcomes small and plain', async () => {
      const ex = await mkExec();
      hook = undefined as never;
      registry.unregister('task.set_priority');
      registry.register('task.set_priority', async () => ({ outcome: { big: 'x'.repeat(5000) } }));
      try {
        await go(ex.id);
      } finally {
        registry.unregister('task.set_priority');
        registry.register('task.set_priority', async (c) => {
          calls.push({
            type: 'task.set_priority',
            step: c.stepIndex,
            attempt: c.attempt,
            key: c.idempotencyKey,
          });
          await c.tx.task.update({ where: { id: c.taskId }, data: { estimate: { increment: 1 } } });
          await hook?.(c);
          return { targetType: 'task', targetId: c.taskId, outcome: { changed: true } };
        });
      }
      expect((await logs(ex.id))[0]!.outcome).toEqual({ truncated: true });
    });
  });

  describe('conditions', () => {
    const withConditions = (conditions: unknown[]) => mkExec({ definition: { conditions } });

    it('runs when every condition holds', async () => {
      const label = await mkLabel(w.pm, w.org.id, project.id, 'bug');
      await prisma.taskLabel.create({ data: { taskId: task.id, labelId: label.id } });
      const ex = await withConditions([
        { type: 'task.status_in', statuses: ['TODO'] },
        { type: 'task.priority_in', priorities: ['MEDIUM'] },
        { type: 'task.has_label', labelId: label.id },
        { type: 'task.is_unassigned' },
      ]);
      expect((await go(ex.id)).kind).toBe('succeeded');
    });

    it('SKIPS the run, with the reason, and does nothing when a condition fails', async () => {
      for (const c of [
        { type: 'task.status_in', statuses: ['COMPLETED'] },
        { type: 'task.priority_in', priorities: ['LOW'] },
        { type: 'task.has_label', labelId: randomUUID() },
      ]) {
        const ex = await withConditions([c]);
        expect(await go(ex.id)).toEqual({
          kind: 'skipped',
          reason: `Condition not met: ${c.type}`,
        });
        expect(await exec(ex.id)).toMatchObject({
          status: 'SKIPPED',
          error: `Condition not met: ${c.type}`,
          nextStep: 0,
        });
        expect((await exec(ex.id)).finishedAt).not.toBeNull();
        expect(await logs(ex.id)).toHaveLength(0);
      }
      await prisma.taskAssignee.create({ data: { taskId: task.id, userId: w.dev.id } });
      const ex = await withConditions([{ type: 'task.is_unassigned' }]);
      expect((await go(ex.id)).kind).toBe('skipped');
      expect(calls).toHaveLength(0);
      expect(await estimate()).toBe(0);
    });

    it('judges the conditions on the task as it is NOW, not as the event saw it', async () => {
      const ex = await withConditions([{ type: 'task.status_in', statuses: ['TODO'] }]);
      await prisma.task.update({ where: { id: task.id }, data: { status: 'COMPLETED' } });
      expect((await go(ex.id)).kind).toBe('skipped');
    });

    it('judges them once: a resumed run is not stopped by what its own earlier steps changed', async () => {
      const ex = await mkExec({
        nextStep: 1,
        attempts: 1,
        definition: { conditions: [{ type: 'task.priority_in', priorities: ['LOW'] }] }, // false now
      });
      await prisma.workflowExecutionLog.create({
        data: {
          organizationId: w.org.id,
          executionId: ex.id,
          stepIndex: 0,
          attempt: 1,
          actionType: 'task.set_priority',
          status: 'SUCCEEDED',
          idempotencyKey: `${ex.id}:0`,
        },
      });
      expect((await go(ex.id)).kind).toBe('succeeded');
      expect(calls.map((c) => c.step)).toEqual([1, 2]);
    });

    it('fails (not skips) when a saved condition is invalid, and acts on nothing', async () => {
      for (const conditions of [
        [{ type: 'task.mystery' }],
        [{ type: 'task.status_in', statuses: ['NOPE'] }],
        [{ type: 'task.status_in', statuses: [] }],
        'not-an-array',
      ]) {
        const ex = await withConditions(conditions as never);
        const out = await go(ex.id);
        expect(out).toEqual({
          kind: 'failed',
          error: 'The saved workflow run is damaged or unsupported',
        });
        expect((await exec(ex.id)).status).toBe('FAILED');
      }
      expect(calls).toHaveLength(0);
    });
  });

  describe('damaged or impossible runs', () => {
    it('fails an unsupported definition version, unknown action type or damaged context, without acting', async () => {
      const bad = [
        await mkExec({ definition: { schemaVersion: 9 } }),
        await mkExec({ definition: { actions: [{ type: 'http.request', url: 'https://x' }] } }),
        await mkExec({ definition: { actions: [{ type: 'task.set_priority' }] } }),
        await mkExec({ context: { hello: 'world' } }),
        await mkExec({ context: eventOf({ title: 'leak' }) }),
        await mkExec({ nextStep: 4 }), // beyond the 3 actions
      ];
      for (const ex of bad) {
        expect((await go(ex.id)).kind).toBe('failed');
        expect(await exec(ex.id)).toMatchObject({ status: 'FAILED' });
        expect((await exec(ex.id)).error).toMatch(/damaged|impossible/);
      }
      expect(calls).toHaveLength(0);
      expect(await estimate()).toBe(0);
    });

    it('leaves finished runs alone: succeeded, skipped and failed are never run again', async () => {
      const done = await mkExec({
        status: 'SUCCEEDED',
        finishedAt: new Date(),
        nextStep: 3,
        attempts: 1,
      });
      const skipped = await mkExec({
        status: 'SKIPPED',
        finishedAt: new Date(),
        error: 'Condition not met',
      });
      const failed = await mkExec({
        status: 'FAILED',
        finishedAt: new Date(),
        error: 'boom',
        nextStep: 1,
        attempts: 2,
      });
      for (const ex of [done, skipped, failed]) {
        for (let i = 0; i < 3; i++) {
          expect(await go(ex.id)).toEqual({ kind: 'already_final', status: ex.status });
        }
      }
      expect(calls).toHaveLength(0);
      expect(await exec(failed.id)).toMatchObject({
        status: 'FAILED',
        error: 'boom',
        nextStep: 1,
        attempts: 2,
      });
      expect(await prisma.workflowExecutionLog.count()).toBe(0);
    });

    it('continues an interrupted run found marked RUNNING (nobody holds its lock)', async () => {
      const ex = await mkExec({ status: 'RUNNING', attempts: 1 });
      expect((await go(ex.id)).kind).toBe('succeeded');
      expect((await exec(ex.id)).attempts).toBe(2);
      expect(calls).toHaveLength(3);
    });

    it('says "gone" for an execution that does not exist, or belongs to another organization', async () => {
      const ex = await mkExec();
      expect(await runner.run(w.org.id, randomUUID(), randomUUID(), 1)).toEqual({ kind: 'gone' });
      expect(await runner.run(w.otherOrg.id, ex.id, ex.workflowId, 1)).toEqual({ kind: 'gone' });
      expect((await exec(ex.id)).status).toBe('QUEUED'); // untouched
      expect(calls).toHaveLength(0);
    });

    it('refuses a message that names a different workflow than its execution', async () => {
      const ex = await mkExec();
      const other = await mkWorkflow();
      await expect(runner.run(w.org.id, ex.id, other.id, 1)).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      expect((await exec(ex.id)).status).toBe('QUEUED');
      expect(calls).toHaveLength(0);
    });

    it('refuses messages that are not execution messages', async () => {
      const m = (payload: unknown) =>
        ({
          id: randomUUID(),
          organizationId: w.org.id,
          type: 'workflow.execution.run',
          payload,
          attempt: 1,
        }) as OutboxMessage;
      await expect(runner.handle(m({ nope: true }))).rejects.toBeInstanceOf(UnrecoverableError);
      await expect(runner.handle(m(null))).rejects.toBeInstanceOf(UnrecoverableError);
    });
  });

  describe('scope and targets are checked before any action', () => {
    it('fails a project workflow whose run is about another project', async () => {
      const other = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      const wf = await mkWorkflow({ projectId: other.id });
      const ex = await mkExec({ workflow: wf }); // event is about `project`
      expect(await go(ex.id)).toEqual({
        kind: 'failed',
        error: 'The task is outside the workflow’s scope',
      });
      expect(calls).toHaveLength(0);
    });

    it('fails a workflow whose workspace is not the project’s workspace', async () => {
      const ws2 = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Second', slug: 'second2' },
      });
      const wf = await mkWorkflow({ workspaceId: ws2.id });
      const ex = await mkExec({ workflow: wf });
      expect((await go(ex.id)).kind).toBe('failed');
      expect(calls).toHaveLength(0);
    });

    it('lets a project workflow and a workspace workflow act on their own scope', async () => {
      const own = await mkExec({ workflow: await mkWorkflow({ projectId: project.id }) });
      const wide = await mkExec({ workflow: await mkWorkflow() });
      expect((await go(own.id)).kind).toBe('succeeded');
      expect((await go(wide.id)).kind).toBe('succeeded');
    });

    it('fails a run whose event names another organization', async () => {
      const ex = await mkExec({ context: eventOf({ organizationId: w.otherOrg.id }) });
      expect(await go(ex.id)).toEqual({
        kind: 'failed',
        error: 'The event belongs to another organization',
      });
      expect(calls).toHaveLength(0);
    });

    it('skips when the task is gone, in another project, or in another organization', async () => {
      const otherProject = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      const elsewhere = await mkTask(w.member, w.org.id, otherProject.id);
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      const theirs = await mkTask(w.outsider, w.otherOrg.id, theirProject.id);
      for (const taskId of [randomUUID(), elsewhere.id, theirs.id]) {
        const ex = await mkExec({ context: eventOf({ taskId }) });
        expect(await go(ex.id)).toEqual({ kind: 'skipped', reason: 'The task no longer exists' });
      }
      expect(calls).toHaveLength(0);
      const untouched = await prisma.task.findMany({
        where: { id: { in: [elsewhere.id, theirs.id] } },
      });
      expect(untouched.every((t) => t.estimate === null)).toBe(true);
    });

    it('skips when the workflow is switched off, or the project archived or gone', async () => {
      const off = await mkExec({ workflow: await mkWorkflow({ enabled: false }) });
      expect(await go(off.id)).toEqual({
        kind: 'skipped',
        reason: 'The workflow was switched off',
      });

      const wf = await mkWorkflow();
      const archived = await mkExec({ workflow: wf });
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } });
      expect(await go(archived.id)).toEqual({ kind: 'skipped', reason: 'The project is archived' });

      const gone = await mkExec({ workflow: wf, context: eventOf({ projectId: randomUUID() }) });
      expect(await go(gone.id)).toEqual({
        kind: 'skipped',
        reason: 'The project no longer exists',
      });
      expect(calls).toHaveLength(0);
    });
  });

  describe('partial failure and retry', () => {
    const failOnce = (step: number, error: Error) => {
      let failed = false;
      hook = (c) => {
        if (c.stepIndex === step && !failed) {
          failed = true;
          throw error;
        }
      };
    };

    it('keeps the earlier steps, undoes the failed one and asks for a retry', async () => {
      failOnce(1, new Error('temporary glitch'));
      const ex = await mkExec();
      const out = await go(ex.id, 1);
      expect(out).toEqual({ kind: 'retry', error: 'Unexpected error (Error)' });
      expect(await exec(ex.id)).toMatchObject({
        status: 'QUEUED',
        nextStep: 1,
        attempts: 1,
        error: 'Unexpected error (Error)',
        finishedAt: null,
      });
      expect(await estimate()).toBe(1); // step 0 kept; step 1's own change was undone
      expect((await logs(ex.id)).map((l) => [l.stepIndex, l.attempt, l.status])).toEqual([
        [0, 1, 'SUCCEEDED'],
        [1, 1, 'FAILED'],
      ]);
    });

    it('tells the queue to retry (throws) so backoff applies', async () => {
      failOnce(0, new Error('glitch'));
      const ex = await mkExec();
      const message = {
        id: randomUUID(),
        organizationId: w.org.id,
        type: 'workflow.execution.run',
        payload: { executionId: ex.id, workflowId: ex.workflowId },
        attempt: 1,
      } as OutboxMessage;
      await expect(runner.handle(message)).rejects.toThrow('Unexpected error (Error)');
    });

    it('resumes at the failed step and never repeats a step that succeeded', async () => {
      failOnce(1, new Error('glitch'));
      const ex = await mkExec();
      await go(ex.id, 1);
      calls = [];
      expect(await go(ex.id, 2)).toEqual({ kind: 'succeeded' });
      expect(calls.map((c) => [c.step, c.attempt])).toEqual([
        [1, 2],
        [2, 2],
      ]); // step 0 is not run again
      expect(await estimate()).toBe(3); // 3 steps, 3 changes: nothing doubled
      expect(await exec(ex.id)).toMatchObject({
        status: 'SUCCEEDED',
        nextStep: 3,
        attempts: 2,
        error: null,
      });
      expect((await logs(ex.id)).map((l) => [l.stepIndex, l.attempt, l.status])).toEqual([
        [0, 1, 'SUCCEEDED'],
        [1, 1, 'FAILED'],
        [1, 2, 'SUCCEEDED'],
        [2, 2, 'SUCCEEDED'],
      ]);
    });

    it('survives several failures in different steps', async () => {
      const failedAt = new Set<string>();
      hook = (c) => {
        const k = `${c.stepIndex}`;
        if (!failedAt.has(k)) {
          failedAt.add(k);
          throw new Error('flaky');
        }
      };
      const ex = await mkExec();
      for (let attempt = 1; attempt <= 4; attempt++) {
        const out = await go(ex.id, attempt);
        expect(out.kind).toBe(attempt < 4 ? 'retry' : 'succeeded');
      }
      expect(await estimate()).toBe(3);
      expect((await exec(ex.id)).attempts).toBe(4);
      expect(
        await prisma.workflowExecutionLog.count({
          where: { executionId: ex.id, status: 'SUCCEEDED' },
        }),
      ).toBe(3);
    });

    it('does not repeat a step whose log already says it succeeded (second lock)', async () => {
      const ex = await mkExec({ nextStep: 0 });
      await prisma.workflowExecutionLog.create({
        data: {
          organizationId: w.org.id,
          executionId: ex.id,
          stepIndex: 0,
          attempt: 1,
          actionType: 'task.set_priority',
          status: 'SUCCEEDED',
          idempotencyKey: `${ex.id}:0`,
        },
      });
      expect((await go(ex.id, 2)).kind).toBe('succeeded');
      expect(calls.map((c) => c.step)).toEqual([1, 2]);
      expect((await exec(ex.id)).nextStep).toBe(3);
    });

    it('does not put the failure details of an unexpected error into the log', async () => {
      hook = () => {
        throw new Error('password=hunter2 at /srv/secret/path.ts:12');
      };
      const ex = await mkExec();
      await go(ex.id, 1);
      const raw = JSON.stringify([await exec(ex.id), await logs(ex.id)]);
      expect(raw).not.toContain('hunter2');
      expect(raw).not.toContain('/srv/secret');
    });
  });

  describe('permanent failure and exhausted retries', () => {
    it('fails at once on a permanent error, keeping earlier steps and showing the message', async () => {
      hook = (c) => {
        if (c.stepIndex === 1)
          throw new PermanentActionError('The person is not in this organization');
      };
      const ex = await mkExec();
      expect(await go(ex.id)).toEqual({
        kind: 'failed',
        error: 'The person is not in this organization',
      });
      expect(await exec(ex.id)).toMatchObject({
        status: 'FAILED',
        nextStep: 1,
        error: 'The person is not in this organization',
      });
      expect((await exec(ex.id)).finishedAt).not.toBeNull();
      expect(calls.map((c) => c.step)).toEqual([0, 1]); // step 2 never ran
      expect(await estimate()).toBe(1);
      expect((await logs(ex.id)).map((l) => [l.stepIndex, l.status, l.error])).toEqual([
        [0, 'SUCCEEDED', null],
        [1, 'FAILED', 'The person is not in this organization'],
      ]);
    });

    it('does not throw for a permanent failure (the queue has nothing to retry)', async () => {
      hook = () => {
        throw new PermanentActionError('Nope');
      };
      const ex = await mkExec();
      const message = {
        id: randomUUID(),
        organizationId: w.org.id,
        type: 'workflow.execution.run',
        payload: { executionId: ex.id, workflowId: ex.workflowId },
        attempt: 1,
      } as OutboxMessage;
      await expect(runner.handle(message)).resolves.toMatchObject({ kind: 'failed' });
    });

    it('fails permanently when an action has no handler', async () => {
      registry.unregister('task.assign');
      try {
        const ex = await mkExec();
        expect(await go(ex.id)).toEqual({ kind: 'failed', error: 'This action is not available' });
        expect(calls.map((c) => c.step)).toEqual([0, 1]);
      } finally {
        registry.register('task.assign', async (c) => {
          calls.push({
            type: 'task.assign',
            step: c.stepIndex,
            attempt: c.attempt,
            key: c.idempotencyKey,
          });
          await c.tx.task.update({ where: { id: c.taskId }, data: { estimate: { increment: 1 } } });
          await hook?.(c);
          return { targetType: 'task', targetId: c.taskId, outcome: { changed: true } };
        });
      }
    });

    it('gives up after the last queue attempt, keeps the run FAILED and does not throw', async () => {
      hook = (c) => {
        if (c.stepIndex === 1) throw new Error('always broken');
      };
      const ex = await mkExec();
      config.attempts = 3;
      expect((await go(ex.id, 1)).kind).toBe('retry');
      expect((await go(ex.id, 2)).kind).toBe('retry');
      expect(await go(ex.id, 3)).toEqual({
        kind: 'failed',
        error: 'Gave up after 3 tries: Unexpected error (Error)',
      });
      expect(await exec(ex.id)).toMatchObject({ status: 'FAILED', nextStep: 1, attempts: 3 });
      expect(
        (await logs(ex.id)).filter((l) => l.status === 'FAILED').map((l) => l.attempt),
      ).toEqual([1, 2, 3]);
      expect(await estimate()).toBe(1); // step 0 once; step 1 never stuck
    });

    it('leaves a FAILED run ready for a manual retry, which resumes at the failed step', async () => {
      let broken = true;
      hook = (c) => {
        if (c.stepIndex === 1 && broken) throw new PermanentActionError('Label was removed');
      };
      const ex = await mkExec();
      await go(ex.id);
      expect((await exec(ex.id)).status).toBe('FAILED');
      expect(await go(ex.id)).toEqual({ kind: 'already_final', status: 'FAILED' }); // not retried by itself

      broken = false;
      calls = [];
      // What the manual retry of slice 6 will do: the guard allows FAILED -> QUEUED, nothing else.
      await prisma.workflowExecution.update({
        where: { id: ex.id },
        data: { status: 'QUEUED', finishedAt: null, error: null },
      });
      expect((await go(ex.id)).kind).toBe('succeeded');
      expect(calls.map((c) => [c.step, c.attempt])).toEqual([
        [1, 2],
        [2, 2],
      ]);
      expect(await estimate()).toBe(3);
      expect((await logs(ex.id)).map((l) => [l.stepIndex, l.attempt, l.status])).toEqual([
        [0, 1, 'SUCCEEDED'],
        [1, 1, 'FAILED'],
        [1, 2, 'SUCCEEDED'],
        [2, 2, 'SUCCEEDED'],
      ]);
    });

    it('never lets a SUCCEEDED run be queued again', async () => {
      const ex = await mkExec();
      await go(ex.id);
      await expect(
        prisma.workflowExecution.update({
          where: { id: ex.id },
          data: { status: 'QUEUED', finishedAt: null },
        }),
      ).rejects.toThrow(/finished/);
    });
  });

  describe('concurrent workers and duplicate jobs', () => {
    it('runs each step once when many workers get the same execution at the same moment', async () => {
      hook = async () => {
        await new Promise((r) => setTimeout(r, 150)); // keep the lock for a while
      };
      const ex = await mkExec();
      const outcomes = await Promise.all(Array.from({ length: 8 }, () => go(ex.id)));
      const kinds = outcomes.map((o) => o.kind);
      expect(kinds.filter((k) => k === 'succeeded')).toHaveLength(1);
      expect(kinds.filter((k) => k === 'busy' || k === 'already_final')).toHaveLength(7);
      expect(kinds).toContain('busy');
      expect(calls.map((c) => c.step)).toEqual([0, 1, 2]);
      expect(await estimate()).toBe(3);
      expect(await logs(ex.id)).toHaveLength(3);
      expect((await exec(ex.id)).attempts).toBe(1);
    });

    it('lets different executions run side by side', async () => {
      hook = async () => {
        await new Promise((r) => setTimeout(r, 50));
      };
      const a = await mkExec();
      const b = await mkExec();
      const out = await Promise.all([go(a.id), go(b.id)]);
      expect(out.map((o) => o.kind)).toEqual(['succeeded', 'succeeded']);
      expect(calls).toHaveLength(6);
    });

    it('ignores duplicate jobs for a finished execution', async () => {
      const ex = await mkExec();
      await go(ex.id);
      const before = calls.length;
      const again = await Promise.all(Array.from({ length: 6 }, () => go(ex.id)));
      expect(again.every((o) => o.kind === 'already_final' || o.kind === 'busy')).toBe(true);
      expect(again.some((o) => o.kind === 'already_final')).toBe(true);
      expect(calls.length).toBe(before);
      expect(await estimate()).toBe(3);
      expect(await logs(ex.id)).toHaveLength(3);
    });

    it('does not make a waiting worker run a step twice after a failing worker saved its progress', async () => {
      let failed = false;
      hook = async (c) => {
        await new Promise((r) => setTimeout(r, 80));
        if (c.stepIndex === 1 && !failed) {
          failed = true;
          throw new Error('glitch');
        }
      };
      const ex = await mkExec();
      const first = await Promise.all([go(ex.id, 1), go(ex.id, 2), go(ex.id, 2)]);
      expect(first.map((o) => o.kind).sort()).toEqual(['busy', 'busy', 'retry']);
      const final = await go(ex.id, 2);
      expect(final.kind).toBe('succeeded');
      expect(await estimate()).toBe(3);
      expect(calls.filter((c) => c.step === 0)).toHaveLength(1);
    });
  });

  describe('when the worker dies', () => {
    /** Kills the database connection of the run's own transaction, as a crash would. */
    const crashAt = (step: number, when: 'during' | 'after') => {
      let crashed = false;
      hook = async (c) => {
        if (c.stepIndex !== step || crashed) return;
        crashed = true;
        const [row] = await c.tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        const pid = row!.pid;
        void when;
        await prisma.$queryRaw`SELECT pg_terminate_backend(${pid})`;
      };
    };

    it('before an action starts: nothing was done, the run is still queued and runs completely later', async () => {
      const ex = await mkExec();
      crashAt(0, 'during'); // the connection dies as step 0 begins
      await expect(go(ex.id)).rejects.toThrow();
      // (even step 0's own change is gone)
      expect(await exec(ex.id)).toMatchObject({ status: 'QUEUED', nextStep: 0, attempts: 0 });
      expect(await logs(ex.id)).toHaveLength(0);
      expect(await estimate()).toBe(0);
      calls = [];
      expect((await go(ex.id)).kind).toBe('succeeded');
      expect(await estimate()).toBe(3);
    });

    it('during an action: that action and everything unsaved is undone, earlier steps were saved or all are redone once', async () => {
      const ex = await mkExec();
      crashAt(1, 'during');
      await expect(go(ex.id)).rejects.toThrow();
      const after = await exec(ex.id);
      expect(after.status).toBe('QUEUED');
      expect(after.nextStep).toBe(0); // the run is one transaction: no half-saved progress
      expect(await estimate()).toBe(0);
      expect(await logs(ex.id)).toHaveLength(0);
      calls = [];
      expect((await go(ex.id)).kind).toBe('succeeded');
      expect(calls.map((c) => c.step)).toEqual([0, 1, 2]);
      expect(await estimate()).toBe(3); // every change exactly once
    });

    it('after an action succeeded but before the step counter moved: its change is undone with it, so nothing is repeated', async () => {
      const ex = await mkExec();
      // Step 2 is the last action: its change is done in memory, its log line and the step
      // counter are not saved yet when the connection dies.
      crashAt(2, 'after');
      await expect(go(ex.id)).rejects.toThrow();
      expect(await estimate()).toBe(0);
      expect(await prisma.workflowExecutionLog.count({ where: { executionId: ex.id } })).toBe(0);
      expect((await exec(ex.id)).nextStep).toBe(0);
      calls = [];
      expect((await go(ex.id)).kind).toBe('succeeded');
      expect(await estimate()).toBe(3); // 3, never 4 or 6
      expect(
        await prisma.workflowExecutionLog.count({
          where: { executionId: ex.id, status: 'SUCCEEDED' },
        }),
      ).toBe(3);
    });

    it('keeps saved progress from EARLIER attempts when a later attempt crashes', async () => {
      let failed = false;
      hook = (c) => {
        if (c.stepIndex === 1 && !failed) {
          failed = true;
          throw new Error('glitch');
        }
      };
      const ex = await mkExec();
      await go(ex.id, 1); // step 0 saved, step 1 failed
      hook = null;
      crashAt(2, 'during');
      await expect(go(ex.id, 2)).rejects.toThrow();
      expect(await exec(ex.id)).toMatchObject({ status: 'QUEUED', nextStep: 1, attempts: 1 });
      expect(await estimate()).toBe(1);
      calls = [];
      expect((await go(ex.id, 3)).kind).toBe('succeeded');
      expect(calls.map((c) => c.step)).toEqual([1, 2]);
      expect(await estimate()).toBe(3);
    });
  });

  describe('recovering executions that were left queued', () => {
    const age = (id: string, minutes: number) =>
      prisma.$executeRaw`UPDATE "workflow_executions" SET "createdAt" = now() - make_interval(mins => ${minutes}) WHERE "id" = ${id}::uuid`;
    const runMessages = () =>
      prisma.outboxEvent.findMany({ where: { type: 'workflow.execution.run' } });
    let recovery: WorkflowRecovery;
    beforeAll(() => {
      recovery = app.get(WorkflowRecovery);
    });

    it('queues a fresh run message for an old QUEUED execution that has no recent message', async () => {
      const ex = await mkExec();
      await age(ex.id, 30);
      expect(await recovery.requeueStale(5 * 60_000)).toBe(1);
      const [msg] = await runMessages();
      expect(msg).toMatchObject({ organizationId: w.org.id, status: 'PENDING' });
      expect(msg!.payload).toEqual({ executionId: ex.id, workflowId: ex.workflowId });
    });

    it('leaves alone: new executions, finished ones, and ones that already have a recent message', async () => {
      const old = new Date(Date.now() - 30 * 60_000);
      await mkExec(); // too new
      await mkExec({ status: 'SUCCEEDED', finishedAt: new Date(), createdAt: old });
      await mkExec({ status: 'FAILED', finishedAt: new Date(), error: 'x', createdAt: old });
      await mkExec({ status: 'SKIPPED', finishedAt: new Date(), createdAt: old });
      const queued = await mkExec({ createdAt: old });
      await prisma.outboxEvent.create({
        data: {
          organizationId: w.org.id,
          type: 'workflow.execution.run',
          payload: { executionId: queued.id, workflowId: queued.workflowId },
        },
      });
      expect(await recovery.requeueStale(5 * 60_000)).toBe(0);
    });

    it('is safe to repeat: the second round adds nothing', async () => {
      const ex = await mkExec();
      await age(ex.id, 30);
      expect(await recovery.requeueStale(5 * 60_000)).toBe(1);
      expect(await recovery.requeueStale(5 * 60_000)).toBe(0);
      expect(await runMessages()).toHaveLength(1);
    });

    it('also picks up an interrupted RUNNING run, and keeps each message in its own organization', async () => {
      const ex = await mkExec({ status: 'RUNNING', attempts: 1 });
      await age(ex.id, 30);
      await recovery.requeueStale(5 * 60_000);
      expect((await runMessages())[0]!.organizationId).toBe(ex.organizationId);
    });

    it('re-queues in batches', async () => {
      for (let i = 0; i < 3; i++) await age((await mkExec()).id, 30);
      expect(await recovery.requeueStale(5 * 60_000, 2)).toBe(2);
      expect(await recovery.requeueStale(5 * 60_000, 2)).toBe(1);
    });
  });
});
