import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, mkProject, resetProjectData, World } from './project-helpers';

/** The database rules behind workflow automation (ADR-031), attacked directly. */
describe('Workflow database rules', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let ws2: { id: string };
  let project: { id: string };
  let n = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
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
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
  });

  const trigger = { type: 'task.created' };
  const actions = [
    { type: 'task.set_priority', priority: 'HIGH' },
    { type: 'task.add_comment', text: 'Hello' },
  ];
  const definition = { schemaVersion: 1, trigger, conditions: [], actions };

  const mkWorkflow = (over: Record<string, unknown> = {}) => {
    n += 1;
    return prisma.workflow.create({
      data: {
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        name: `Workflow ${n}`,
        triggerType: 'task.created',
        trigger,
        conditions: [],
        actions,
        createdById: w.admin.id,
        ...over,
      } as never,
    });
  };

  const mkExecution = (workflowId: string, over: Record<string, unknown> = {}) =>
    prisma.workflowExecution.create({
      data: {
        organizationId: w.org.id,
        workflowId,
        workflowName: 'Workflow',
        workflowVersion: 1,
        definition,
        eventId: randomUUID(),
        eventType: 'task.created',
        context: { taskId: randomUUID() },
        ...over,
      } as never,
    });

  const mkLog = (executionId: string, over: Record<string, unknown> = {}) => {
    const stepIndex = (over.stepIndex as number | undefined) ?? 0;
    return prisma.workflowExecutionLog.create({
      data: {
        organizationId: w.org.id,
        executionId,
        stepIndex,
        attempt: 1,
        actionType: actions[stepIndex]?.type ?? 'task.set_priority',
        status: 'SUCCEEDED',
        idempotencyKey: `${executionId}:${stepIndex}`,
        ...over,
      } as never,
    });
  };

  describe('workflows and their scope', () => {
    it('starts switched off, at version 1', async () => {
      const wf = await mkWorkflow();
      expect(wf).toMatchObject({ enabled: false, version: 1, schemaVersion: 1, projectId: null });
    });

    it('can be workspace-level or project-level', async () => {
      await expect(mkWorkflow()).resolves.toMatchObject({ projectId: null });
      await expect(mkWorkflow({ projectId: project.id })).resolves.toMatchObject({
        projectId: project.id,
      });
    });

    it('refuses a project of ANOTHER workspace', async () => {
      const other = await mkProject(w.pm, w.org.id, ws2.id, 'Beta');
      await expect(mkWorkflow({ projectId: other.id })).rejects.toThrow(
        /project is not in the workflow/,
      );
    });

    it('refuses a project of ANOTHER organization', async () => {
      const foreign = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Gamma');
      await expect(mkWorkflow({ projectId: foreign.id })).rejects.toThrow();
    });

    it('refuses a workspace of another organization', async () => {
      await expect(mkWorkflow({ workspaceId: w.otherWorkspace.id })).rejects.toThrow();
    });

    it('refuses to change its scope later', async () => {
      const wf = await mkWorkflow({ projectId: project.id });
      await expect(
        prisma.workflow.update({ where: { id: wf.id }, data: { projectId: null } }),
      ).rejects.toThrow(/cannot change its scope/);
      await expect(
        prisma.workflow.update({
          where: { id: wf.id },
          data: {
            workspace: { connect: { id_organizationId: { id: ws2.id, organizationId: w.org.id } } },
          },
        }),
      ).rejects.toThrow();
      const wf2 = await mkWorkflow();
      await expect(
        prisma.$executeRaw`UPDATE "workflows" SET "workspaceId" = ${ws2.id}::uuid WHERE "id" = ${wf2.id}::uuid`,
      ).rejects.toThrow(/cannot change its scope/);
      await expect(
        prisma.$executeRaw`UPDATE "workflows" SET "organizationId" = ${w.otherOrg.id}::uuid WHERE "id" = ${wf2.id}::uuid`,
      ).rejects.toThrow();
    });

    it('still lets name, enabled and the definition change', async () => {
      const wf = await mkWorkflow();
      await expect(
        prisma.workflow.update({
          where: { id: wf.id },
          data: { enabled: true, name: 'Renamed', version: { increment: 1 } },
        }),
      ).resolves.toMatchObject({ enabled: true, name: 'Renamed', version: 2 });
    });

    it('only allows the approved trigger types', async () => {
      await expect(
        mkWorkflow({ triggerType: 'http.request', trigger: { type: 'http.request' } }),
      ).rejects.toThrow();
      for (const t of [
        'task.created',
        'task.status_changed',
        'task.assigned',
        'github.pull_request.merged',
      ]) {
        await expect(mkWorkflow({ triggerType: t, trigger: { type: t } })).resolves.toBeDefined();
      }
    });

    it('keeps the stored trigger and its type column in step', async () => {
      await expect(
        mkWorkflow({ triggerType: 'task.assigned', trigger: { type: 'task.created' } }),
      ).rejects.toThrow();
      await expect(mkWorkflow({ trigger: 'task.created' })).rejects.toThrow();
    });

    it('needs 1 to 10 actions in an array, and at most 10 conditions', async () => {
      await expect(mkWorkflow({ actions: [] })).rejects.toThrow();
      await expect(mkWorkflow({ actions: { type: 'task.assign' } })).rejects.toThrow();
      await expect(
        mkWorkflow({ actions: Array.from({ length: 11 }, () => actions[0]) }),
      ).rejects.toThrow();
      await expect(
        mkWorkflow({
          conditions: Array.from({ length: 11 }, () => ({ type: 'task.is_unassigned' })),
        }),
      ).rejects.toThrow();
      await expect(mkWorkflow({ conditions: {} })).rejects.toThrow();
    });

    it('needs a sensible name and description', async () => {
      await expect(mkWorkflow({ name: 'a' })).rejects.toThrow();
      await expect(mkWorkflow({ name: '   ' })).rejects.toThrow();
      await expect(mkWorkflow({ name: 'x'.repeat(101) })).rejects.toThrow();
      await expect(mkWorkflow({ description: 'x'.repeat(501) })).rejects.toThrow();
    });

    it('refuses version numbers below 1', async () => {
      await expect(mkWorkflow({ version: 0 })).rejects.toThrow();
      await expect(mkWorkflow({ schemaVersion: 0 })).rejects.toThrow();
    });

    it('is deleted with its project, but a workspace-level one survives', async () => {
      const mine = await mkWorkflow({ projectId: project.id });
      const wide = await mkWorkflow();
      await prisma.project.delete({ where: { id: project.id } });
      expect(await prisma.workflow.findUnique({ where: { id: mine.id } })).toBeNull();
      expect(await prisma.workflow.findUnique({ where: { id: wide.id } })).not.toBeNull();
    });

    it('is deleted with its workspace', async () => {
      const wf = await mkWorkflow({ workspaceId: ws2.id });
      await prisma.workspace.delete({ where: { id: ws2.id } });
      expect(await prisma.workflow.findUnique({ where: { id: wf.id } })).toBeNull();
      ws2 = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Second', slug: 'second' },
      });
    });
  });

  describe('executions', () => {
    it('is unique per workflow and event, so the same event runs a workflow once', async () => {
      const wf = await mkWorkflow();
      const eventId = randomUUID();
      await mkExecution(wf.id, { eventId });
      await expect(mkExecution(wf.id, { eventId })).rejects.toThrow(/Unique constraint/);
    });

    it('lets the same event run DIFFERENT workflows', async () => {
      const a = await mkWorkflow();
      const b = await mkWorkflow();
      const eventId = randomUUID();
      await mkExecution(a.id, { eventId });
      await expect(mkExecution(b.id, { eventId })).resolves.toBeDefined();
    });

    it('stays at one run when the same event is claimed simultaneously', async () => {
      const wf = await mkWorkflow();
      const eventId = randomUUID();
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => mkExecution(wf.id, { eventId })),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await prisma.workflowExecution.count({ where: { workflowId: wf.id } })).toBe(1);
    });

    it('cannot belong to a workflow of another organization', async () => {
      const wf = await mkWorkflow();
      await expect(mkExecution(wf.id, { organizationId: w.otherOrg.id })).rejects.toThrow();
    });

    it('starts queued, with nothing done yet', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      expect(ex).toMatchObject({
        status: 'QUEUED',
        attempts: 0,
        nextStep: 0,
        depth: 0,
        ancestorWorkflowIds: [],
      });
    });

    it('refuses chains deeper than 3, or whose recorded chain does not match the depth', async () => {
      const wf = await mkWorkflow();
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      await expect(
        mkExecution(wf.id, { depth: 3, ancestorWorkflowIds: ids }),
      ).resolves.toBeDefined();
      await expect(
        mkExecution(wf.id, { depth: 4, ancestorWorkflowIds: [...ids, randomUUID()] }),
      ).rejects.toThrow();
      await expect(
        mkExecution(wf.id, { depth: 2, ancestorWorkflowIds: [randomUUID()] }),
      ).rejects.toThrow();
      await expect(mkExecution(wf.id, { depth: -1 })).rejects.toThrow();
    });

    it('refuses a workflow inside its own chain', async () => {
      const wf = await mkWorkflow();
      await expect(
        mkExecution(wf.id, { depth: 1, ancestorWorkflowIds: [wf.id] }),
      ).rejects.toThrow();
    });

    it('keeps "finished" and "has a finish time" together', async () => {
      const wf = await mkWorkflow();
      await expect(mkExecution(wf.id, { status: 'SUCCEEDED' })).rejects.toThrow();
      await expect(
        mkExecution(wf.id, { status: 'QUEUED', finishedAt: new Date() }),
      ).rejects.toThrow();
      await expect(
        mkExecution(wf.id, { status: 'SUCCEEDED', finishedAt: new Date() }),
      ).resolves.toBeDefined();
    });

    it('needs an error message for a failed run', async () => {
      const wf = await mkWorkflow();
      await expect(
        mkExecution(wf.id, { status: 'FAILED', finishedAt: new Date() }),
      ).rejects.toThrow();
      await expect(
        mkExecution(wf.id, { status: 'FAILED', finishedAt: new Date(), error: 'boom' }),
      ).resolves.toBeDefined();
    });

    it('refuses nonsense counters and a definition without actions', async () => {
      const wf = await mkWorkflow();
      await expect(mkExecution(wf.id, { attempts: -1 })).rejects.toThrow();
      await expect(mkExecution(wf.id, { nextStep: -1 })).rejects.toThrow();
      await expect(
        mkExecution(wf.id, {
          definition: { schemaVersion: 1, trigger, conditions: [], actions: [] },
        }),
      ).rejects.toThrow();
      await expect(mkExecution(wf.id, { definition: 'text' })).rejects.toThrow();
      await expect(mkExecution(wf.id, { context: [] })).rejects.toThrow();
    });

    it('cannot have the facts of the run rewritten', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      const update = (data: Record<string, unknown>) =>
        prisma.workflowExecution.update({ where: { id: ex.id }, data: data as never });
      await expect(
        update({ definition: { ...definition, actions: [actions[0]] } }),
      ).rejects.toThrow(/cannot be changed/);
      await expect(update({ eventId: randomUUID() })).rejects.toThrow(/cannot be changed/);
      await expect(update({ workflowName: 'Other' })).rejects.toThrow(/cannot be changed/);
      await expect(update({ workflowVersion: 9 })).rejects.toThrow(/cannot be changed/);
      await expect(update({ context: { taskId: randomUUID() } })).rejects.toThrow(
        /cannot be changed/,
      );
      await expect(update({ depth: 1 })).rejects.toThrow();
    });

    it('walks queued -> running -> succeeded and then is final', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      await prisma.workflowExecution.update({
        where: { id: ex.id },
        data: { status: 'RUNNING', startedAt: new Date(), attempts: 1 },
      });
      await prisma.workflowExecution.update({
        where: { id: ex.id },
        data: { status: 'SUCCEEDED', finishedAt: new Date() },
      });
      await expect(
        prisma.workflowExecution.update({
          where: { id: ex.id },
          data: { status: 'QUEUED', finishedAt: null },
        }),
      ).rejects.toThrow(/finished workflow execution cannot be changed/);
      await expect(
        prisma.workflowExecution.update({ where: { id: ex.id }, data: { error: 'x' } }),
      ).rejects.toThrow(/finished/);
    });

    it('treats a skipped run as final too', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      await prisma.workflowExecution.update({
        where: { id: ex.id },
        data: { status: 'SKIPPED', finishedAt: new Date() },
      });
      await expect(
        prisma.workflowExecution.update({
          where: { id: ex.id },
          data: { status: 'RUNNING', finishedAt: null },
        }),
      ).rejects.toThrow(/finished/);
    });

    it('lets a failed run be queued again (manual retry), and nothing else', async () => {
      const ex = await mkExecution((await mkWorkflow()).id, {
        status: 'FAILED',
        finishedAt: new Date(),
        error: 'boom',
        attempts: 3,
        nextStep: 1,
      });
      await expect(
        prisma.workflowExecution.update({
          where: { id: ex.id },
          data: { status: 'SUCCEEDED', finishedAt: new Date() },
        }),
      ).rejects.toThrow(/only be queued again/);
      await expect(
        prisma.workflowExecution.update({
          where: { id: ex.id },
          data: { status: 'RUNNING', finishedAt: null },
        }),
      ).rejects.toThrow(/only be queued again/);
      const retried = await prisma.workflowExecution.update({
        where: { id: ex.id },
        data: { status: 'QUEUED', finishedAt: null, error: null },
      });
      expect(retried).toMatchObject({ status: 'QUEUED', nextStep: 1, attempts: 3 }); // resumes where it stopped
    });

    it('never lowers the attempt counter', async () => {
      const ex = await mkExecution((await mkWorkflow()).id, { attempts: 2 });
      await expect(
        prisma.workflowExecution.update({ where: { id: ex.id }, data: { attempts: 1 } }),
      ).rejects.toThrow(/only go up/);
    });

    it('is deleted with its workflow, and keeps its own copy of the definition meanwhile', async () => {
      const wf = await mkWorkflow();
      const ex = await mkExecution(wf.id);
      await prisma.workflow.update({
        where: { id: wf.id },
        data: { actions: [actions[0]] as never, version: 2 },
      });
      expect(
        (await prisma.workflowExecution.findUniqueOrThrow({ where: { id: ex.id } })).definition,
      ).toEqual(definition);
      await prisma.workflow.delete({ where: { id: wf.id } });
      expect(await prisma.workflowExecution.findUnique({ where: { id: ex.id } })).toBeNull();
    });
  });

  describe('execution logs', () => {
    it('records a step of the run', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      await expect(
        mkLog(ex.id, { targetType: 'task', targetId: randomUUID(), outcome: { changed: true } }),
      ).resolves.toMatchObject({ stepIndex: 0, status: 'SUCCEEDED' });
    });

    it('only describes steps the run really has', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      await expect(mkLog(ex.id, { stepIndex: 2, idempotencyKey: `${ex.id}:2` })).rejects.toThrow(
        /does not match a step/,
      );
      await expect(mkLog(ex.id, { stepIndex: 0, actionType: 'task.assign' })).rejects.toThrow(
        /does not match a step/,
      );
      await expect(
        mkLog(ex.id, {
          stepIndex: 1,
          actionType: 'task.set_priority',
          idempotencyKey: `${ex.id}:1`,
        }),
      ).rejects.toThrow(/does not match a step/);
    });

    it('uses the key "<run>:<step>" for idempotency, nothing else', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      await expect(mkLog(ex.id, { idempotencyKey: 'anything' })).rejects.toThrow();
      await expect(mkLog(ex.id, { idempotencyKey: `${randomUUID()}:0` })).rejects.toThrow();
    });

    it('keeps failed attempts and the later success as separate lines', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      await mkLog(ex.id, { attempt: 1, status: 'FAILED', error: 'timeout' });
      await mkLog(ex.id, { attempt: 2, status: 'FAILED', error: 'timeout again' });
      await mkLog(ex.id, { attempt: 3, status: 'SUCCEEDED' });
      expect(await prisma.workflowExecutionLog.count({ where: { executionId: ex.id } })).toBe(3);
    });

    it('lets a step SUCCEED only once, whatever the attempt number', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      await mkLog(ex.id, { attempt: 1, status: 'SUCCEEDED' });
      await expect(mkLog(ex.id, { attempt: 2, status: 'SUCCEEDED' })).rejects.toThrow(
        /Unique constraint/,
      );
      await expect(mkLog(ex.id, { attempt: 1, status: 'FAILED', error: 'x' })).rejects.toThrow(
        /Unique constraint/,
      ); // same attempt number
    });

    it('keeps that promise when two workers finish the same step at the same moment', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) => mkLog(ex.id, { attempt: i + 1, status: 'SUCCEEDED' })),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(
        await prisma.workflowExecutionLog.count({
          where: { executionId: ex.id, status: 'SUCCEEDED' },
        }),
      ).toBe(1);
    });

    it('needs an error message when a step failed, and sane numbers', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      await expect(mkLog(ex.id, { status: 'FAILED' })).rejects.toThrow();
      await expect(mkLog(ex.id, { attempt: 0 })).rejects.toThrow();
      await expect(
        mkLog(ex.id, { stepIndex: -1, idempotencyKey: `${ex.id}:-1` }),
      ).rejects.toThrow();
    });

    it('can never be edited', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      const log = await mkLog(ex.id, { status: 'FAILED', error: 'boom' });
      await expect(
        prisma.workflowExecutionLog.update({
          where: { id: log.id },
          data: { error: 'nothing happened' },
        }),
      ).rejects.toThrow(/cannot be changed/);
      await expect(
        prisma.workflowExecutionLog.update({
          where: { id: log.id },
          data: { status: 'SUCCEEDED' },
        }),
      ).rejects.toThrow(/cannot be changed/);
    });

    it('cannot belong to a run of another organization', async () => {
      const ex = await mkExecution((await mkWorkflow()).id);
      await expect(mkLog(ex.id, { organizationId: w.otherOrg.id })).rejects.toThrow();
    });

    it('is deleted with its run', async () => {
      const wf = await mkWorkflow();
      const ex = await mkExecution(wf.id);
      await mkLog(ex.id);
      await prisma.workflow.delete({ where: { id: wf.id } });
      expect(await prisma.workflowExecutionLog.count()).toBe(0);
    });
  });

  it('removes everything when the organization is deleted', async () => {
    const org = await prisma.organization.create({
      data: { name: 'Temp', slug: `temp-${randomUUID().slice(0, 6)}`, ownerId: w.admin.id },
    });
    const ws = await prisma.workspace.create({
      data: { organizationId: org.id, name: 'W', slug: 'w' },
    });
    const wf = await prisma.workflow.create({
      data: {
        organizationId: org.id,
        workspaceId: ws.id,
        name: 'Temp flow',
        triggerType: 'task.created',
        trigger,
        conditions: [],
        actions,
        createdById: w.admin.id,
      } as never,
    });
    const ex = await prisma.workflowExecution.create({
      data: {
        organizationId: org.id,
        workflowId: wf.id,
        workflowName: 'x',
        workflowVersion: 1,
        definition,
        eventId: randomUUID(),
        eventType: 'task.created',
        context: {},
      } as never,
    });
    await prisma.workflowExecutionLog.create({
      data: {
        organizationId: org.id,
        executionId: ex.id,
        stepIndex: 0,
        attempt: 1,
        actionType: 'task.set_priority',
        status: 'SUCCEEDED',
        idempotencyKey: `${ex.id}:0`,
      } as never,
    });
    await prisma.organization.delete({ where: { id: org.id } });
    expect(await prisma.workflow.count({ where: { organizationId: org.id } })).toBe(0);
    expect(await prisma.workflowExecution.count({ where: { organizationId: org.id } })).toBe(0);
    expect(await prisma.workflowExecutionLog.count({ where: { organizationId: org.id } })).toBe(0);
  });
});
