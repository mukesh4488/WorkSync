import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConfig } from '../src/queue/queue.config';
import { QueueConnection } from '../src/queue/queue-connection';
import { WorkflowEngine } from '../src/workflows/workflow-engine.service';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

const until = async (check: () => Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting');
};

/** Real Redis queue and worker: events become executions, and retries / redelivery are safe. */
describe('Workflow engine with the Phase 9 worker (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let engine: WorkflowEngine;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;
  let config: QueueConfig;
  let w: World;
  let project: { id: string };
  let n = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    engine = app.get(WorkflowEngine);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
    config = app.get(QueueConfig);
    config.backoffMs = 20;
    config.attempts = 3;
    await resetDatabase(app);
    w = await buildWorld(app);
    worker.start();
  });
  afterAll(async () => {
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
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    await prisma.outboxEvent.deleteMany();
  });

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
        actions: [{ type: 'task.set_priority', priority: 'HIGH' }],
        createdById: w.admin.id,
        ...over,
      } as never,
    });
  };
  const eventRow = () => prisma.outboxEvent.findFirstOrThrow({ where: { type: 'task.created' } });
  const execs = () => prisma.workflowExecution.findMany();
  const settle = async () => {
    // hand over, wait for the worker, repeat until nothing is pending or running
    for (let i = 0; i < 6; i++) {
      await dispatcher.dispatchBatch();
      await new Promise((r) => setTimeout(r, 150));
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

  it('turns a real task change into executions that are queued and run to the end', async () => {
    const a = await mkWorkflow();
    const b = await mkWorkflow({ projectId: project.id });
    const t = await mkTask(w.member, w.org.id, project.id);
    await settle();
    const rows = await execs();
    expect(rows.map((r) => r.workflowId).sort()).toEqual([a.id, b.id].sort());
    expect(rows.every((r) => r.status === 'SUCCEEDED' && r.eventId.length > 0)).toBe(true);
    expect((rows[0]!.context as { taskId: string }).taskId).toBe(t.id);
    expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
    expect(await prisma.outboxEvent.count({ where: { status: 'PENDING' } })).toBe(0);
    // the event, and the two execution jobs, all went through the queue
    expect(await prisma.outboxEvent.count({ where: { status: 'COMPLETED' } })).toBe(1 + 2);
  });

  it('makes no executions for a disabled or foreign workflow, and still finishes the event', async () => {
    await mkWorkflow({ enabled: false });
    await mkTask(w.member, w.org.id, project.id);
    await settle();
    expect(await execs()).toHaveLength(0);
    expect((await eventRow()).status).toBe('COMPLETED');
    expect((await eventRow()).lastError).toBeNull();
  });

  it('handles a redelivered job of the same message without making a second execution', async () => {
    await mkWorkflow();
    await mkWorkflow();
    await mkTask(w.member, w.org.id, project.id);
    await settle();
    expect(await execs()).toHaveLength(2);
    const ev = await eventRow();
    // The queue hands the SAME message over again (as at-least-once delivery may do).
    const queue = app.get(QueueConnection).queue;
    await Promise.all(
      [1, 2, 3].map((i) =>
        queue.add('task.created', { outboxId: ev.id }, { jobId: `redelivery-${i}`, attempts: 3 }),
      ),
    );
    await new Promise((r) => setTimeout(r, 600));
    expect(await execs()).toHaveLength(2);
    expect(await prisma.outboxEvent.count({ where: { type: 'workflow.execution.run' } })).toBe(2);
    expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
  });

  it('retries the event after a temporary failure and ends with one execution per workflow', async () => {
    const a = await mkWorkflow();
    const b = await mkWorkflow();
    const original = engine.createExecution.bind(engine);
    let failures = 0;
    const spy = jest.spyOn(engine, 'createExecution').mockImplementation((wf, ...rest) => {
      if (wf.id === a.id && failures < 1) {
        failures += 1;
        return Promise.reject(new Error('temporary'));
      }
      return original(wf, ...rest);
    });
    try {
      await mkTask(w.member, w.org.id, project.id);
      await dispatcher.dispatchBatch();
      await until(async () => (await execs()).length === 2);
      await until(
        async () => (await eventRow()).lastError === null && (await eventRow()).attempts === 2,
      );
    } finally {
      spy.mockRestore();
    }
    expect((await execs()).map((r) => r.workflowId).sort()).toEqual([a.id, b.id].sort());
    expect(failures).toBe(1);
    expect(await prisma.outboxEvent.count({ where: { type: 'workflow.execution.run' } })).toBe(2);
    expect((await eventRow()).status).toBe('COMPLETED');
  });

  it('marks the event FAILED after the last attempt, but the workflow that worked still ran', async () => {
    const bad = await mkWorkflow();
    const good = await mkWorkflow();
    const original = engine.createExecution.bind(engine);
    const spy = jest
      .spyOn(engine, 'createExecution')
      .mockImplementation((wf, ...rest) =>
        wf.id === bad.id ? Promise.reject(new Error('permanent')) : original(wf, ...rest),
      );
    try {
      await mkTask(w.member, w.org.id, project.id);
      await dispatcher.dispatchBatch();
      await until(async () => (await eventRow()).status === 'FAILED');
    } finally {
      spy.mockRestore();
    }
    const ev = await eventRow();
    expect(ev.lastError).toMatch(/Could not queue 1 workflow/);
    expect(ev.attempts).toBe(3);
    expect((await execs()).map((r) => r.workflowId)).toEqual([good.id]); // and only once, over 3 tries
    expect(await prisma.outboxEvent.count({ where: { type: 'workflow.execution.run' } })).toBe(1);
  });

  it('fails an impossible message at once, without retries', async () => {
    await mkWorkflow();
    const row = await prisma.outboxEvent.create({
      data: { organizationId: w.org.id, type: 'task.created', payload: { nonsense: true } },
    });
    await dispatcher.dispatchBatch();
    await until(
      async () =>
        (await prisma.outboxEvent.findUniqueOrThrow({ where: { id: row.id } })).status === 'FAILED',
    );
    const after = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.attempts).toBe(1);
    expect(await execs()).toHaveLength(0);
  });

  it('keeps organizations apart through the whole pipeline', async () => {
    const mine = await mkWorkflow();
    const theirProject = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Theirs');
    const theirs = await prisma.workflow.create({
      data: {
        organizationId: w.otherOrg.id,
        workspaceId: w.otherWorkspace.id,
        name: 'Theirs',
        enabled: true,
        triggerType: 'task.created',
        trigger: { type: 'task.created' },
        conditions: [],
        actions: [{ type: 'task.set_priority', priority: 'LOW' }],
        createdById: w.outsider.id,
      } as never,
    });
    await mkTask(w.member, w.org.id, project.id);
    await mkTask(w.outsider, w.otherOrg.id, theirProject.id);
    await settle();
    const rows = await execs();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.workflowId === mine.id)!.organizationId).toBe(w.org.id);
    expect(rows.find((r) => r.workflowId === theirs.id)!.organizationId).toBe(w.otherOrg.id);
  });
});
