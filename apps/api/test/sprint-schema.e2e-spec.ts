import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, mkProject, resetProjectData, World } from './project-helpers';

/**
 * The database rules behind sprints (ADR-029), attacked directly: even if the API had a bug, or two
 * requests arrived at the same moment, these must still hold.
 */
describe('Sprint database rules', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.sprint.deleteMany();
  });

  let counter = 0;
  const mkSprint = (
    over: Record<string, unknown> = {},
    workspaceId = w.workspace.id,
    orgId = w.org.id,
  ) => {
    counter += 1;
    const name = (over.name as string | undefined) ?? `Sprint ${counter}`;
    return prisma.sprint.create({
      data: {
        organizationId: orgId,
        workspaceId,
        name,
        nameKey: name.toLowerCase(),
        startDate: new Date('2026-12-07'),
        endDate: new Date('2026-12-20'),
        createdById: w.pm.id,
        ...over,
      },
    });
  };
  const mkTask = async (
    projectId: string,
    orgId = w.org.id,
    extra: Record<string, unknown> = {},
  ) => {
    counter += 1;
    return prisma.task.create({
      data: {
        organizationId: orgId,
        projectId,
        number: counter,
        title: `Task ${counter}`,
        position: counter * 1000,
        createdById: w.pm.id,
        ...extra,
      },
    });
  };
  const link = (sprintId: string, taskId: string, over: Record<string, unknown> = {}) =>
    prisma.sprintTask.create({
      data: { sprintId, taskId, organizationId: w.org.id, addedById: w.pm.id, ...over },
    });
  const activate = (id: string) =>
    prisma.sprint.update({ where: { id }, data: { status: 'ACTIVE', startedAt: new Date() } });
  const complete = (id: string) =>
    prisma.sprint.update({
      where: { id },
      data: { status: 'COMPLETED', completedAt: new Date(), report: { version: 1 } },
    });

  describe('migration safety', () => {
    it('leaves existing tasks untouched: estimate is empty and statuses are as before', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Old data');
      const task = await mkTask(project.id, w.org.id, { status: 'IN_PROGRESS' });
      expect(task.estimate).toBeNull();
      expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe(
        'IN_PROGRESS',
      );
    });
  });

  describe('sprint rows', () => {
    it('keeps the end on or after the start', async () => {
      await expect(mkSprint({ endDate: new Date('2026-12-06') })).rejects.toThrow();
      await expect(mkSprint({ endDate: new Date('2026-12-07') })).resolves.toBeDefined();
    });

    it('makes sprint names unique per workspace (not per organization)', async () => {
      await mkSprint({ name: 'Alpha' });
      await expect(mkSprint({ name: 'Alpha' })).rejects.toThrow();
      await expect(
        mkSprint({ name: 'Alpha' }, w.otherWorkspace.id, w.otherOrg.id),
      ).resolves.toBeDefined();
    });

    it('keeps status, timestamps and report consistent', async () => {
      const s = await mkSprint();
      await expect(
        prisma.sprint.update({ where: { id: s.id }, data: { status: 'ACTIVE' } }),
      ).rejects.toThrow(); // no startedAt
      await expect(
        prisma.sprint.update({
          where: { id: s.id },
          data: { status: 'COMPLETED', startedAt: new Date(), completedAt: new Date() },
        }),
      ).rejects.toThrow(); // no report
      await expect(mkSprint({ report: { version: 1 } })).rejects.toThrow(); // a planned sprint has no report
      await expect(activate(s.id)).resolves.toBeDefined();
      await expect(complete(s.id)).resolves.toBeDefined();
    });

    it('allows only ONE active sprint per workspace, even when started at the same moment', async () => {
      const [a, b, c] = [
        await mkSprint(),
        await mkSprint(),
        await mkSprint({}, w.otherWorkspace.id, w.otherOrg.id),
      ];
      const results = await Promise.allSettled([activate(a.id), activate(b.id)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      await expect(activate(c.id)).resolves.toBeDefined(); // another workspace is independent
      expect(
        await prisma.sprint.count({ where: { workspaceId: w.workspace.id, status: 'ACTIVE' } }),
      ).toBe(1);
    });

    it('allows a new active sprint once the old one is completed', async () => {
      const a = await mkSprint();
      await activate(a.id);
      await complete(a.id);
      await expect(activate((await mkSprint()).id)).resolves.toBeDefined();
    });

    it('freezes a completed sprint: its report, name and dates can never change again', async () => {
      const s = await mkSprint();
      await activate(s.id);
      await complete(s.id);
      await expect(
        prisma.sprint.update({
          where: { id: s.id },
          data: { report: { version: 1, tampered: true } },
        }),
      ).rejects.toThrow(/cannot be changed/);
      await expect(
        prisma.sprint.update({ where: { id: s.id }, data: { name: 'Renamed' } }),
      ).rejects.toThrow(/cannot be changed/);
      await expect(
        prisma.sprint.update({ where: { id: s.id }, data: { status: 'PLANNED' } }),
      ).rejects.toThrow();
      expect((await prisma.sprint.findUniqueOrThrow({ where: { id: s.id } })).report).toEqual({
        version: 1,
      });
    });
  });

  describe('tasks in sprints', () => {
    it('puts a task in at most ONE open sprint, even when added at the same moment', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'P1');
      const task = await mkTask(project.id);
      const [a, b] = [await mkSprint(), await mkSprint()];
      const results = await Promise.allSettled([link(a.id, task.id), link(b.id, task.id)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await prisma.sprintTask.count({ where: { taskId: task.id, isOpen: true } })).toBe(1);
    });

    it('lets a task be in the same sprint only once', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'P2');
      const task = await mkTask(project.id);
      const s = await mkSprint();
      await link(s.id, task.id);
      await expect(link(s.id, task.id)).rejects.toThrow();
    });

    it('lets tasks of several projects of the workspace share a sprint', async () => {
      const [p1, p2] = [
        await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha'),
        await mkProject(w.pm, w.org.id, w.workspace.id, 'Bravo'),
      ];
      const s = await mkSprint();
      await link(s.id, (await mkTask(p1.id)).id);
      await link(s.id, (await mkTask(p2.id)).id);
      expect(await prisma.sprintTask.count({ where: { sprintId: s.id } })).toBe(2);
    });

    it('refuses a task from another workspace of the same organization', async () => {
      const ws2 = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Second', slug: 'second-ws' },
      });
      const project = await prisma.project.create({
        data: {
          organizationId: w.org.id,
          workspaceId: ws2.id,
          name: 'Other',
          key: 'OTH',
          createdById: w.pm.id,
        },
      });
      const task = await mkTask(project.id);
      await expect(link((await mkSprint()).id, task.id)).rejects.toThrow(/different workspace/);
      await prisma.workspace.delete({ where: { id: ws2.id } });
    });

    it('refuses a task or sprint from another organization (the organization must match)', async () => {
      const foreign = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Foreign');
      const foreignTask = await mkTask(foreign.id, w.otherOrg.id, { createdById: w.outsider.id });
      const mine = await mkSprint();
      await expect(link(mine.id, foreignTask.id)).rejects.toThrow(); // task of another organization
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Mine');
      const task = await mkTask(project.id);
      const foreignSprint = await mkSprint(
        { createdById: w.outsider.id },
        w.otherWorkspace.id,
        w.otherOrg.id,
      );
      await expect(link(foreignSprint.id, task.id)).rejects.toThrow(); // sprint of another organization
    });

    it('refuses subtasks, which follow their parent', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Sub');
      const parent = await mkTask(project.id);
      const child = await mkTask(project.id, w.org.id, { parentTaskId: parent.id });
      const s = await mkSprint();
      await expect(link(s.id, child.id)).rejects.toThrow(/Subtasks/);
      await expect(link(s.id, parent.id)).resolves.toBeDefined();
    });

    it('refuses to add tasks to a completed sprint', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Done');
      const task = await mkTask(project.id);
      const s = await mkSprint();
      await activate(s.id);
      await complete(s.id);
      await expect(link(s.id, task.id)).rejects.toThrow(/completed sprint/);
    });

    it('keeps outcomes honest: open rows have none, closed rows always have one', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Out');
      const task = await mkTask(project.id);
      const s = await mkSprint();
      await expect(link(s.id, task.id, { outcome: 'DONE' })).rejects.toThrow();
      await link(s.id, task.id);
      await expect(
        prisma.sprintTask.update({
          where: { sprintId_taskId: { sprintId: s.id, taskId: task.id } },
          data: { isOpen: false },
        }),
      ).rejects.toThrow();
    });

    it('freezes finished entries and lets the task join a later sprint', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Carry');
      const task = await mkTask(project.id);
      const [a, b] = [await mkSprint(), await mkSprint()];
      await link(a.id, task.id);
      await activate(a.id);
      const key = { sprintId_taskId: { sprintId: a.id, taskId: task.id } };
      await prisma.sprintTask.update({
        where: key,
        data: { isOpen: false, outcome: 'CARRIED_OVER' },
      });
      await complete(a.id);
      await expect(
        prisma.sprintTask.update({ where: key, data: { outcome: 'DONE' } }),
      ).rejects.toThrow(/cannot be changed/);
      await expect(link(b.id, task.id)).resolves.toBeDefined(); // carried over
      expect(await prisma.sprintTask.count({ where: { taskId: task.id } })).toBe(2); // history kept
    });
  });

  describe('estimates', () => {
    it('accepts 0 to 100 or nothing, and refuses everything else', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Est');
      await expect(mkTask(project.id, w.org.id, { estimate: 0 })).resolves.toBeDefined();
      await expect(mkTask(project.id, w.org.id, { estimate: 100 })).resolves.toBeDefined();
      await expect(mkTask(project.id, w.org.id, { estimate: 101 })).rejects.toThrow();
      await expect(mkTask(project.id, w.org.id, { estimate: -1 })).rejects.toThrow();
    });
  });

  describe('history and cleanup', () => {
    it('never edits history entries, and keeps them when the task is deleted', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Hist');
      const task = await mkTask(project.id);
      const s = await mkSprint();
      const event = await prisma.sprintEvent.create({
        data: {
          organizationId: w.org.id,
          sprintId: s.id,
          type: 'TASK_ADDED',
          taskId: task.id,
          actorId: w.pm.id,
          metadata: { key: 'H-1' },
        },
      });
      await expect(
        prisma.sprintEvent.update({ where: { id: event.id }, data: { type: 'TASK_REMOVED' } }),
      ).rejects.toThrow(/cannot be edited/);
      await link(s.id, task.id);
      await prisma.task.delete({ where: { id: task.id } });
      expect(await prisma.sprintTask.count({ where: { sprintId: s.id } })).toBe(0); // the link goes with the task
      expect(await prisma.sprintEvent.count({ where: { sprintId: s.id } })).toBe(1); // the history stays
    });

    it('removes everything when a workspace, project or organization goes away, even finished sprints', async () => {
      const ws2 = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Temp', slug: 'temp-ws' },
      });
      const project = await prisma.project.create({
        data: {
          organizationId: w.org.id,
          workspaceId: ws2.id,
          name: 'T',
          key: 'TMP',
          createdById: w.pm.id,
        },
      });
      const task = await mkTask(project.id);
      const s = await mkSprint({}, ws2.id);
      await link(s.id, task.id);
      await activate(s.id);
      await prisma.sprintTask.update({
        where: { sprintId_taskId: { sprintId: s.id, taskId: task.id } },
        data: { isOpen: false, outcome: 'DONE' },
      });
      await complete(s.id);
      await prisma.project.delete({ where: { id: project.id } });
      expect(await prisma.sprintTask.count({ where: { sprintId: s.id } })).toBe(0);
      await prisma.workspace.delete({ where: { id: ws2.id } });
      expect(await prisma.sprint.count({ where: { id: s.id } })).toBe(0);
    });
  });
});
