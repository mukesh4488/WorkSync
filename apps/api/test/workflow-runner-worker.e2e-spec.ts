import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConfig } from '../src/queue/queue.config';
import { QueueConnection } from '../src/queue/queue-connection';
import {
  PermanentActionError,
  WorkflowActionRegistry,
  type ActionContext,
} from '../src/workflows/action-registry';
import { WorkflowRecovery } from '../src/workflows/workflow-recovery.service';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

const TYPES = ['task.set_priority', 'task.add_comment'] as const;

/** The whole path with a real Redis queue: event -> execution -> job -> run, with retries. */
describe('Workflow runner with the Phase 9 worker (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;
  let config: QueueConfig;
  let registry: WorkflowActionRegistry;
  let w: World;
  let project: { id: string };
  let calls: { step: number; attempt: number }[];
  let hook: ((c: ActionContext) => void) | null;
  let originals: [(typeof TYPES)[number], ReturnType<WorkflowActionRegistry['get']>][];
  let n = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
    config = app.get(QueueConfig);
    registry = app.get(WorkflowActionRegistry);
    config.backoffMs = 20;
    await resetDatabase(app);
    w = await buildWorld(app);
    originals = TYPES.map((t) => [t, registry.get(t)]);
    for (const type of TYPES) registry.unregister(type);
    for (const type of TYPES) {
      registry.register(type, async (c) => {
        calls.push({ step: c.stepIndex, attempt: c.attempt });
        await c.tx.task.update({ where: { id: c.taskId }, data: { estimate: { increment: 1 } } });
        hook?.(c);
        return { targetType: 'task', targetId: c.taskId };
      });
    }
    worker.start();
  });
  afterAll(async () => {
    for (const [type, handler] of originals) {
      registry.unregister(type);
      registry.register(type, handler!);
    }
    await worker.stop();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    await app.close();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.workflow.deleteMany();
    await prisma.outboxEvent.deleteMany();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    config.attempts = 3;
    calls = [];
    hook = null;
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    await prisma.outboxEvent.deleteMany();
  });

  const mkWorkflow = () => {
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
        actions: [
          { type: 'task.set_priority', priority: 'HIGH' },
          { type: 'task.add_comment', text: 'Hi' },
        ],
        createdById: w.admin.id,
      } as never,
    });
  };
  const settle = async (ms = 900) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await dispatcher.dispatchBatch();
      await new Promise((r) => setTimeout(r, 100));
    }
    await quiet();
  };

  /** Until every message has reached COMPLETED or FAILED (at most 10 s; a test that expects otherwise asserts it). */
  const quiet = async () => {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      await dispatcher.dispatchBatch();
      const open = await prisma.outboxEvent.count({
        where: { status: { in: ['PENDING', 'DISPATCHED', 'PROCESSING'] } },
      });
      if (open === 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const execs = () => prisma.workflowExecution.findMany();
  const estimate = async (id: string) =>
    (await prisma.task.findUniqueOrThrow({ where: { id } })).estimate;

  it('runs a real task event all the way: event, execution, job, steps, logs', async () => {
    const wf = await mkWorkflow();
    const t = await mkTask(w.member, w.org.id, project.id, { estimate: 0 });
    await settle();
    const [ex] = await execs();
    expect(ex).toMatchObject({ workflowId: wf.id, status: 'SUCCEEDED', nextStep: 2, attempts: 1 });
    expect(await estimate(t.id)).toBe(2);
    expect(
      await prisma.workflowExecutionLog.count({
        where: { executionId: ex!.id, status: 'SUCCEEDED' },
      }),
    ).toBe(2);
    expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
  });

  it('retries a failed step through the queue with backoff, resuming at that step', async () => {
    await mkWorkflow();
    let failed = false;
    hook = (c) => {
      if (c.stepIndex === 1 && !failed) {
        failed = true;
        throw new Error('temporary');
      }
    };
    const t = await mkTask(w.member, w.org.id, project.id, { estimate: 0 });
    await settle(1500);
    const [ex] = await execs();
    expect(ex).toMatchObject({ status: 'SUCCEEDED', nextStep: 2, attempts: 2, error: null });
    expect(calls.map((c) => [c.step, c.attempt])).toEqual([
      [0, 1],
      [1, 1],
      [1, 2],
    ]); // step 0 only once
    expect(await estimate(t.id)).toBe(2);
    const run = await prisma.outboxEvent.findFirstOrThrow({
      where: { type: 'workflow.execution.run' },
    });
    expect(run).toMatchObject({ status: 'COMPLETED', lastError: null, attempts: 2 });
  });

  it('after the last attempt the run is FAILED (kept for a manual retry) and the job is not left failing', async () => {
    await mkWorkflow();
    hook = (c) => {
      if (c.stepIndex === 1) throw new Error('always');
    };
    const t = await mkTask(w.member, w.org.id, project.id, { estimate: 0 });
    await settle(2000);
    const [ex] = await execs();
    expect(ex).toMatchObject({ status: 'FAILED', nextStep: 1, attempts: 3 });
    expect(ex!.error).toMatch(/Gave up after 3 tries/);
    expect(await estimate(t.id)).toBe(1);
    expect(
      await prisma.workflowExecutionLog.count({ where: { executionId: ex!.id, status: 'FAILED' } }),
    ).toBe(3);
    const run = await prisma.outboxEvent.findFirstOrThrow({
      where: { type: 'workflow.execution.run' },
    });
    expect(run.status).toBe('COMPLETED');
  });

  it('does not retry a permanent failure', async () => {
    await mkWorkflow();
    hook = (c) => {
      if (c.stepIndex === 0) throw new PermanentActionError('Target is gone');
    };
    await mkTask(w.member, w.org.id, project.id);
    await settle();
    const [ex] = await execs();
    expect(ex).toMatchObject({ status: 'FAILED', attempts: 1, error: 'Target is gone' });
    expect(calls).toHaveLength(1);
  });

  it('runs once when the queue delivers the same execution job several times', async () => {
    await mkWorkflow();
    const t = await mkTask(w.member, w.org.id, project.id, { estimate: 0 });
    await settle();
    const run = await prisma.outboxEvent.findFirstOrThrow({
      where: { type: 'workflow.execution.run' },
    });
    const queue = app.get(QueueConnection).queue;
    await Promise.all(
      [1, 2, 3, 4].map((i) =>
        queue.add(
          'workflow.execution.run',
          { outboxId: run.id },
          { jobId: `again-${i}`, attempts: 3 },
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 700));
    expect(await estimate(t.id)).toBe(2);
    expect(calls).toHaveLength(2);
    expect((await execs())[0]).toMatchObject({ status: 'SUCCEEDED', attempts: 1 });
    expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
  });

  it('recovers an execution whose job was lost, and runs it', async () => {
    const wf = await mkWorkflow();
    const t = await mkTask(w.member, w.org.id, project.id, { estimate: 0 });
    // as slice 3 left it: an execution with no job at all (the creating message is dropped)
    await prisma.outboxEvent.deleteMany();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    const ex = await prisma.workflowExecution.create({
      data: {
        organizationId: w.org.id,
        workflowId: wf.id,
        workflowName: wf.name,
        workflowVersion: 1,
        definition: {
          schemaVersion: 1,
          trigger: { type: 'task.created' },
          conditions: [],
          actions: wf.actions,
        } as never,
        eventId: '019a0000-0000-7000-8000-0000000000e1',
        eventType: 'task.created',
        context: {
          version: 1,
          event: 'task.created',
          organizationId: w.org.id,
          workspaceId: w.workspace.id,
          projectId: project.id,
          taskId: t.id,
          actor: { kind: 'user', userId: w.member.id },
          chain: { depth: 0, ancestorWorkflowIds: [] },
        } as never,
        createdAt: new Date(Date.now() - 3_600_000),
      } as never,
    });
    expect(
      (await prisma.workflowExecution.findUniqueOrThrow({ where: { id: ex.id } })).status,
    ).toBe('QUEUED');
    expect(await app.get(WorkflowRecovery).requeueStale(5 * 60_000)).toBe(1);
    await settle();
    expect(
      await prisma.workflowExecution.findUniqueOrThrow({ where: { id: ex.id } }),
    ).toMatchObject({ status: 'SUCCEEDED', nextStep: 2 });
    expect(await estimate(t.id)).toBe(2);
    expect(await app.get(WorkflowRecovery).requeueStale(5 * 60_000)).toBe(0); // nothing left to recover
  });
});
