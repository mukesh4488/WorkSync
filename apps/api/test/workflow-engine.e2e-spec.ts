import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { PrismaService } from '../src/prisma/prisma.service';
import type { OutboxMessage } from '../src/queue/outbox-handlers';
import { OutboxHandlerRegistry } from '../src/queue/outbox-handlers';
import { OutboxService } from '../src/queue/outbox.service';
import { WorkflowEngine } from '../src/workflows/workflow-engine.service';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, mkProject, resetProjectData, World } from './project-helpers';

/** Which workflows an event starts, and how it is kept to one run each (Phase 10, slice 3). */
describe('Workflow engine: matching and idempotency (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let engine: WorkflowEngine;
  let w: World;
  let ws2: { id: string };
  let project: { id: string };
  let project2: { id: string }; // same workspace as `project`
  let projectB: { id: string }; // in the second workspace
  let n = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    engine = app.get(WorkflowEngine);
    await resetDatabase(app);
    w = await buildWorld(app);
    ws2 = await prisma.workspace.create({
      data: { organizationId: w.org.id, name: 'Second', slug: 'second' },
    });
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.workflow.deleteMany();
    await prisma.outboxEvent.deleteMany();
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    project2 = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
    projectB = await mkProject(w.pm, w.org.id, ws2.id, 'Gamma');
    await prisma.outboxEvent.deleteMany();
  });

  const actions = [{ type: 'task.set_priority', priority: 'HIGH' }];
  const mkWorkflow = (over: Record<string, unknown> = {}) => {
    n += 1;
    const trigger = (over.trigger as { type: string } | undefined) ?? { type: 'task.created' };
    return prisma.workflow.create({
      data: {
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        name: `Workflow ${n}`,
        enabled: true,
        triggerType: trigger.type,
        trigger,
        conditions: [],
        actions,
        createdById: w.admin.id,
        ...over,
      } as never,
    });
  };

  const payload = (over: Record<string, unknown> = {}) => ({
    version: 1,
    event: 'task.created',
    organizationId: w.org.id,
    workspaceId: w.workspace.id,
    projectId: project.id,
    taskId: randomUUID(),
    actor: { kind: 'user', userId: w.member.id },
    chain: { depth: 0, ancestorWorkflowIds: [] as string[] },
    ...over,
  });
  const msg = (p: Record<string, unknown> = payload(), over: Partial<OutboxMessage> = {}) =>
    ({
      id: randomUUID(),
      organizationId: w.org.id,
      type: p.event as string,
      payload: p,
      attempt: 1,
      ...over,
    }) as OutboxMessage;
  const execs = () => prisma.workflowExecution.findMany({ orderBy: { id: 'asc' } });
  const runJobs = () => prisma.outboxEvent.findMany({ where: { type: 'workflow.execution.run' } });

  describe('matching', () => {
    it('queues one execution for each workflow that matches, and nothing else', async () => {
      const a = await mkWorkflow();
      const b = await mkWorkflow({ projectId: project.id });
      await mkWorkflow({ trigger: { type: 'task.assigned' } }); // other trigger
      const m = msg();
      const result = await engine.handleEvent(m);
      expect(result.queued).toHaveLength(2);
      const rows = await execs();
      expect(rows.map((r) => r.workflowId).sort()).toEqual([a.id, b.id].sort());
      for (const r of rows) {
        expect(r).toMatchObject({
          organizationId: w.org.id,
          status: 'QUEUED',
          attempts: 0,
          nextStep: 0,
          depth: 0,
          ancestorWorkflowIds: [],
          eventId: m.id,
          eventType: 'task.created',
        });
        expect(r.context).toEqual(m.payload); // ids only: the event itself
      }
    });

    it('keeps a snapshot of the workflow as it was, with its name and version', async () => {
      const wf = await mkWorkflow({ name: 'Raise priority', version: 3 });
      await engine.handleEvent(msg());
      await prisma.workflow.update({
        where: { id: wf.id },
        data: { actions: [{ type: 'task.assign', userId: w.dev.id }] as never },
      });
      const [row] = await execs();
      expect(row).toMatchObject({ workflowName: 'Raise priority', workflowVersion: 3 });
      expect(row!.definition).toEqual({
        schemaVersion: 1,
        trigger: { type: 'task.created' },
        conditions: [],
        actions,
      });
    });

    it('queues each execution as its own message on the existing outbox', async () => {
      await mkWorkflow();
      await mkWorkflow();
      await engine.handleEvent(msg());
      const jobs = await runJobs();
      const rows = await execs();
      expect(jobs).toHaveLength(2);
      for (const j of jobs) {
        expect(j).toMatchObject({ status: 'PENDING', organizationId: w.org.id });
        const p = j.payload as { executionId: string; workflowId: string };
        const row = rows.find((r) => r.id === p.executionId)!;
        expect(row.workflowId).toBe(p.workflowId);
        expect(j.dedupeKey).toBe(`workflow.execution.run:${row.id}`);
      }
    });

    it('applies project scope: a project workflow only for its project, a workspace one for all', async () => {
      const onlyA = await mkWorkflow({ projectId: project.id });
      const onlyB = await mkWorkflow({ projectId: project2.id });
      const wide = await mkWorkflow();
      await engine.handleEvent(msg(payload({ projectId: project.id })));
      await engine.handleEvent(msg(payload({ projectId: project2.id })));
      const by = async (id: string) =>
        (await execs())
          .filter((r) => r.workflowId === id)
          .map((r) => (r.context as { projectId: string }).projectId);
      expect(await by(onlyA.id)).toEqual([project.id]);
      expect(await by(onlyB.id)).toEqual([project2.id]);
      expect((await by(wide.id)).sort()).toEqual([project.id, project2.id].sort());
    });

    it('never matches a workflow of another workspace, even a workspace-wide one', async () => {
      await mkWorkflow({ workspaceId: ws2.id });
      await mkWorkflow({ workspaceId: ws2.id, projectId: projectB.id });
      const result = await engine.handleEvent(msg(payload({ projectId: project.id })));
      expect(result.queued).toHaveLength(0);
      expect(await execs()).toHaveLength(0);
      // ...but they do match events of their own workspace
      const own = await engine.handleEvent(
        msg(payload({ projectId: projectB.id, workspaceId: ws2.id })),
      );
      expect(own.queued).toHaveLength(2);
    });

    it('applies the trigger type and its options', async () => {
      const toDone = await mkWorkflow({
        trigger: { type: 'task.status_changed', to: 'COMPLETED' },
      });
      const any = await mkWorkflow({ trigger: { type: 'task.status_changed' } });
      const forDev = await mkWorkflow({ trigger: { type: 'task.assigned', userId: w.dev.id } });
      const status = (to: string) => payload({ event: 'task.status_changed', from: 'TODO', to });
      await engine.handleEvent(msg(status('IN_PROGRESS')));
      expect((await execs()).map((r) => r.workflowId)).toEqual([any.id]);
      await engine.handleEvent(msg(status('COMPLETED')));
      expect((await execs()).filter((r) => r.workflowId === toDone.id)).toHaveLength(1);
      expect((await execs()).filter((r) => r.workflowId === any.id)).toHaveLength(2);
      const r1 = await engine.handleEvent(
        msg(payload({ event: 'task.assigned', userId: w.member.id })),
      );
      expect(r1.queued).toHaveLength(0);
      const r2 = await engine.handleEvent(
        msg(payload({ event: 'task.assigned', userId: w.dev.id })),
      );
      expect(r2.queued).toHaveLength(1);
      expect((await execs()).some((r) => r.workflowId === forDev.id)).toBe(true);
    });

    it('does not run DISABLED workflows', async () => {
      await mkWorkflow({ enabled: false });
      await mkWorkflow({ enabled: false, projectId: project.id });
      const ok = await mkWorkflow();
      const result = await engine.handleEvent(msg());
      expect((await execs()).map((r) => r.workflowId)).toEqual([ok.id]);
      expect(result.queued).toHaveLength(1);
    });

    it('treats a workflow switched on later as new for NEW events only', async () => {
      const wf = await mkWorkflow({ enabled: false });
      await engine.handleEvent(msg());
      await prisma.workflow.update({ where: { id: wf.id }, data: { enabled: true } });
      expect(await execs()).toHaveLength(0); // the old event is not replayed
      await engine.handleEvent(msg());
      expect(await execs()).toHaveLength(1);
    });

    it('ignores events of an ARCHIVED project, for project and workspace workflows alike', async () => {
      await mkWorkflow({ projectId: project.id });
      await mkWorkflow();
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } });
      const result = await engine.handleEvent(msg());
      expect(result.ignored).toBe('project_archived');
      expect(await execs()).toHaveLength(0);
      expect(await runJobs()).toHaveLength(0);
      // other projects of the workspace still work, and so does the project once unarchived
      expect(
        (await engine.handleEvent(msg(payload({ projectId: project2.id })))).queued,
      ).toHaveLength(1);
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: null } });
      expect((await engine.handleEvent(msg())).queued).toHaveLength(2);
    });

    it('ignores events of a project that no longer exists', async () => {
      await mkWorkflow();
      const gone = payload({ projectId: randomUUID() });
      expect((await engine.handleEvent(msg(gone))).ignored).toBe('project_missing');
      expect(await execs()).toHaveLength(0);
    });

    it('skips a damaged workflow, keeps going and does not retry forever', async () => {
      const bad = await mkWorkflow();
      await prisma.$executeRaw`UPDATE "workflows" SET "actions" = '[{"type":"http.request"}]'::jsonb WHERE "id" = ${bad.id}::uuid`;
      const old = await mkWorkflow({ schemaVersion: 2 });
      const good = await mkWorkflow();
      const result = await engine.handleEvent(msg());
      expect(result.skipped.map((s) => s.reason)).toEqual([
        'broken_definition',
        'broken_definition',
      ]);
      expect(result.skipped.map((s) => s.workflowId).sort()).toEqual([bad.id, old.id].sort());
      expect((await execs()).map((r) => r.workflowId)).toEqual([good.id]);
    });
  });

  describe('organization isolation', () => {
    it('never matches workflows of another organization', async () => {
      const outsider = await prisma.workflow.create({
        data: {
          organizationId: w.otherOrg.id,
          workspaceId: w.otherWorkspace.id,
          name: 'Theirs',
          enabled: true,
          triggerType: 'task.created',
          trigger: { type: 'task.created' },
          conditions: [],
          actions,
          createdById: w.outsider.id,
        } as never,
      });
      const mine = await mkWorkflow();
      await engine.handleEvent(msg());
      expect((await execs()).map((r) => r.workflowId)).toEqual([mine.id]);
      // and an event of the other organization never reaches mine
      const otherProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      await engine.handleEvent(
        msg(
          payload({
            organizationId: w.otherOrg.id,
            workspaceId: w.otherWorkspace.id,
            projectId: otherProject.id,
          }),
          {
            organizationId: w.otherOrg.id,
          },
        ),
      );
      const rows = await execs();
      expect(
        rows.filter((r) => r.organizationId === w.otherOrg.id).map((r) => r.workflowId),
      ).toEqual([outsider.id]);
      expect(rows.filter((r) => r.organizationId === w.org.id).map((r) => r.workflowId)).toEqual([
        mine.id,
      ]);
    });

    it('refuses an event whose payload names another organization than its message', async () => {
      await mkWorkflow();
      await expect(
        engine.handleEvent(msg(payload(), { organizationId: w.otherOrg.id })),
      ).rejects.toBeInstanceOf(UnrecoverableError);
      expect(await execs()).toHaveLength(0);
    });

    it('treats another organization’s project id as a project that does not exist', async () => {
      await mkWorkflow();
      const foreign = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Theirs');
      const result = await engine.handleEvent(msg(payload({ projectId: foreign.id })));
      expect(result.ignored).toBe('project_missing');
      expect(await execs()).toHaveLength(0);
    });

    it('refuses a payload whose workspace is not the project’s workspace', async () => {
      await mkWorkflow({ workspaceId: ws2.id });
      await expect(
        engine.handleEvent(msg(payload({ workspaceId: ws2.id }))), // project is in the first workspace
      ).rejects.toBeInstanceOf(UnrecoverableError);
      expect(await execs()).toHaveLength(0);
    });

    it('refuses messages that are not task events', async () => {
      await mkWorkflow();
      await expect(
        engine.handleEvent(msg({ hello: 'world' }, { type: 'task.created' })),
      ).rejects.toBeInstanceOf(UnrecoverableError);
      await expect(engine.handleEvent(msg(payload({ title: 'leak' })))).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      expect(await execs()).toHaveLength(0);
    });
  });

  describe('chains of workflows', () => {
    const chain = (ids: string[]) => ({ depth: ids.length, ancestorWorkflowIds: ids });
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

    it('runs at depth 0, 1 and 2, recording the chain on the execution', async () => {
      await mkWorkflow();
      for (const depth of [0, 1, 2]) {
        const r = await engine.handleEvent(msg(payload({ chain: chain(ids.slice(0, depth)) })));
        expect(r.queued).toHaveLength(1);
      }
      const rows = await execs();
      expect(rows.map((r) => r.depth).sort()).toEqual([0, 1, 2]);
      const deepest = rows.find((r) => r.depth === 2)!;
      expect(deepest.ancestorWorkflowIds).toEqual(ids.slice(0, 2));
    });

    it('stops at the maximum depth of 3', async () => {
      await mkWorkflow();
      const atThree = await engine.handleEvent(msg(payload({ chain: chain(ids.slice(0, 3)) })));
      expect(atThree.queued).toHaveLength(0);
      expect(atThree.skipped).toEqual([expect.objectContaining({ reason: 'too_deep' })]);
      const atFour = await engine.handleEvent(msg(payload({ chain: chain(ids) })));
      expect(atFour.skipped).toEqual([expect.objectContaining({ reason: 'too_deep' })]);
      expect(await execs()).toHaveLength(0);
      expect(await runJobs()).toHaveLength(0);
    });

    it('never runs the same workflow twice in one chain, but still runs the others', async () => {
      const first = await mkWorkflow();
      const second = await mkWorkflow();
      const r = await engine.handleEvent(msg(payload({ chain: chain([first.id]) })));
      expect(r.skipped).toEqual([{ workflowId: first.id, reason: 'repeats' }]);
      expect((await execs()).map((e) => e.workflowId)).toEqual([second.id]);
      // a longer chain with the repeat in the middle is refused too
      const third = await mkWorkflow();
      const r2 = await engine.handleEvent(msg(payload({ chain: chain([randomUUID(), third.id]) })));
      expect(r2.skipped.map((s) => s.reason)).toContain('repeats');
      expect(await prisma.workflowExecution.count({ where: { workflowId: third.id } })).toBe(0);
    });

    it('lets a workflow run again in a NEW chain', async () => {
      const wf = await mkWorkflow();
      await engine.handleEvent(msg(payload({ chain: chain([wf.id]) })));
      expect(await execs()).toHaveLength(0);
      await engine.handleEvent(msg());
      expect(await execs()).toHaveLength(1);
    });
  });

  describe('the same event twice, or at once', () => {
    it('queues nothing new when the very same message is handled again', async () => {
      await mkWorkflow();
      await mkWorkflow({ projectId: project.id });
      const m = msg();
      const first = await engine.handleEvent(m);
      const second = await engine.handleEvent(m);
      expect(first.queued).toHaveLength(2);
      expect(second.queued).toHaveLength(0);
      expect(second.alreadyQueued).toHaveLength(2);
      expect(await execs()).toHaveLength(2);
      expect(await runJobs()).toHaveLength(2);
    });

    it('creates exactly one execution (and one job) per workflow when delivered concurrently', async () => {
      const a = await mkWorkflow();
      const b = await mkWorkflow({ projectId: project.id });
      const m = msg();
      const results = await Promise.all(Array.from({ length: 12 }, () => engine.handleEvent(m)));
      expect(results.flatMap((r) => r.queued)).toHaveLength(2);
      const rows = await execs();
      expect(rows.map((r) => r.workflowId).sort()).toEqual([a.id, b.id].sort());
      expect(await runJobs()).toHaveLength(2);
    });

    it('treats a different event as a different execution of the same workflow', async () => {
      await mkWorkflow();
      await engine.handleEvent(msg());
      await engine.handleEvent(msg());
      expect(await execs()).toHaveLength(2);
    });

    it('does not queue a job for an execution that already existed', async () => {
      const wf = await mkWorkflow();
      const m = msg();
      await engine.handleEvent(m);
      await prisma.outboxEvent.deleteMany({ where: { type: 'workflow.execution.run' } });
      await engine.handleEvent(m);
      expect(await runJobs()).toHaveLength(0); // the repeat is not the place to re-queue
      expect(await prisma.workflowExecution.count({ where: { workflowId: wf.id } })).toBe(1);
    });
  });

  describe('one workflow failing', () => {
    it('does not stop the others, and a retry queues only what is missing', async () => {
      const a = await mkWorkflow();
      const b = await mkWorkflow();
      const c = await mkWorkflow();
      const original = engine.createExecution.bind(engine);
      const spy = jest.spyOn(engine, 'createExecution').mockImplementation((wf, ...rest) => {
        if (wf.id === b.id) return Promise.reject(new Error('disk on fire'));
        return original(wf, ...rest);
      });
      const m = msg();
      try {
        await expect(engine.handleEvent(m)).rejects.toThrow(/Could not queue 1 workflow/);
      } finally {
        spy.mockRestore();
      }
      expect((await execs()).map((r) => r.workflowId).sort()).toEqual([a.id, c.id].sort());
      expect(await runJobs()).toHaveLength(2);

      const retry = await engine.handleEvent(m); // redelivery after the failure
      expect(retry.queued).toHaveLength(1);
      expect(retry.alreadyQueued.sort()).toEqual([a.id, c.id].sort());
      expect((await execs()).map((r) => r.workflowId).sort()).toEqual([a.id, b.id, c.id].sort());
      expect(await runJobs()).toHaveLength(3);
    });

    it('leaves no half-made execution when its message cannot be written', async () => {
      const a = await mkWorkflow();
      const b = await mkWorkflow();
      const original = app.get(OutboxService).add.bind(app.get(OutboxService));
      const spy = jest.spyOn(app.get(OutboxService), 'add').mockImplementation(((
        tx: never,
        message: { payload: unknown },
      ) => {
        if ((message.payload as { workflowId?: string }).workflowId === a.id) {
          return Promise.reject(new Error('outbox down'));
        }
        return original(tx, message as never);
      }) as never);
      try {
        await expect(engine.handleEvent(msg())).rejects.toThrow(/Could not queue 1/);
      } finally {
        spy.mockRestore();
      }
      expect((await execs()).map((r) => r.workflowId)).toEqual([b.id]); // a's row was rolled back
      expect(await runJobs()).toHaveLength(1);
    });

    it('does not let a skipped workflow (bad chain) hold back a good one', async () => {
      const loop = await mkWorkflow();
      const good = await mkWorkflow();
      await engine.handleEvent(
        msg(payload({ chain: { depth: 1, ancestorWorkflowIds: [loop.id] } })),
      );
      expect((await execs()).map((r) => r.workflowId)).toEqual([good.id]);
    });
  });

  it('uses the engine for every task event type and keeps the queue untouched', () => {
    const registry = app.get(OutboxHandlerRegistry);
    for (const t of [
      'task.created',
      'task.status_changed',
      'task.assigned',
      'workflow.execution.run',
    ]) {
      expect(registry.get(t)).toBeDefined();
    }
    expect(registry.get('github.event.received')).toBeDefined();
  });
});
