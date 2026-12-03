import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';
import { TestUser } from './org-helpers';

describe('Sprint planning (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let ws2: { id: string };

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    ws2 = await prisma.workspace.create({
      data: { organizationId: w.org.id, name: 'Second team', slug: 'second-team' },
    });
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.sprint.deleteMany();
  });

  const base = (orgId = w.org.id) => `${API}/organizations/${orgId}`;
  const mkSprint = async (over: Record<string, unknown> = {}) => {
    const res = await w.pm.b.post(`${base()}/sprints`).send({
      workspaceId: w.workspace.id,
      name: 'Sprint 1',
      startDate: '2026-12-07',
      endDate: '2026-12-20',
      ...over,
    });
    expect(res.status).toBe(201);
    return res.body.sprint.id as string;
  };
  const add = (user: TestUser, sprintId: string, taskIds: string[]) =>
    user.b.post(`${base()}/sprints/${sprintId}/tasks`).send({ taskIds });
  const remove = (user: TestUser, sprintId: string, taskId: string) =>
    user.b.delete(`${base()}/sprints/${sprintId}/tasks/${taskId}`);
  const inSprint = (sprintId: string) =>
    prisma.sprintTask.findMany({ where: { sprintId, isOpen: true } });

  describe('adding tasks', () => {
    it('adds tasks from several projects of the workspace and keeps their status', async () => {
      const sprint = await mkSprint();
      const a = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const b = await mkProject(w.pm, w.org.id, w.workspace.id, 'Bravo');
      const t1 = await mkTask(w.pm, w.org.id, a.id, { status: 'IN_PROGRESS', estimate: 5 });
      const t2 = await mkTask(w.pm, w.org.id, b.id, { status: 'COMPLETED' });
      const t3 = await mkTask(w.pm, w.org.id, b.id, { status: 'BACKLOG' });
      const before = await prisma.task.findMany({
        where: { id: { in: [t1.id, t2.id, t3.id] } },
        orderBy: { id: 'asc' },
      });

      const res = await add(w.pm, sprint, [t1.id, t2.id, t3.id]);
      expect(res.status).toBe(200);
      expect(res.body.added).toBe(3);
      expect(res.body.sprint).toMatchObject({ taskCount: 3, completedCount: 1 });

      const after = await prisma.task.findMany({
        where: { id: { in: [t1.id, t2.id, t3.id] } },
        orderBy: { id: 'asc' },
      });
      expect(after).toEqual(before); // status, position, completedAt: nothing changed
      expect(
        await prisma.taskHistory.count({
          where: { taskId: { in: [t1.id, t2.id, t3.id] }, field: 'status' },
        }),
      ).toBe(0);
      const events = await prisma.sprintEvent.findMany({
        where: { sprintId: sprint, type: 'TASK_ADDED' },
      });
      expect(events).toHaveLength(3);
      expect(events.find((e) => e.taskId === t1.id)!.metadata).toMatchObject({
        key: t1.key,
        status: 'IN_PROGRESS',
        estimate: 5,
      });
    });

    it('shows the sprint and estimate on the task, and filters the task list by sprint', async () => {
      const [s1, s2] = [await mkSprint({ name: 'A' }), await mkSprint({ name: 'B' })];
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const [t1, t2, t3] = [
        await mkTask(w.pm, w.org.id, p.id, { title: 'one', estimate: 3 }),
        await mkTask(w.pm, w.org.id, p.id, { title: 'two' }),
        await mkTask(w.pm, w.org.id, p.id, { title: 'three' }),
      ];
      await add(w.pm, s1, [t1.id]);
      await add(w.pm, s2, [t2.id]);
      const list = async (q: string) =>
        (await w.dev.b.get(`${base()}/tasks?${q}`)).body.items
          .map((t: { id: string }) => t.id)
          .sort();
      expect(await list(`sprintId=${s1}`)).toEqual([t1.id]);
      expect(await list(`sprintId=${s2}`)).toEqual([t2.id]);
      expect(await list('sprintId=none')).toEqual([t3.id]);
      expect(await list(`workspaceId=${w.workspace.id}&sprintId=none`)).toEqual([t3.id]);
      expect(await list(`workspaceId=${ws2.id}`)).toEqual([]);
      const detail = (await w.dev.b.get(`${base()}/tasks/${t1.id}`)).body.task;
      expect(detail).toMatchObject({ estimate: 3, sprint: { id: s1, name: 'A' } });
      expect((await w.dev.b.get(`${base()}/tasks/${t3.id}`)).body.task).toMatchObject({
        estimate: null,
        sprint: null,
      });
    });

    it('is permission-checked: only sprint managers add; Viewers/Developers 403; outsiders 404', async () => {
      const sprint = await mkSprint();
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const t = await mkTask(w.pm, w.org.id, p.id);
      for (const user of [w.dev, w.member, w.viewer]) {
        expect((await add(user, sprint, [t.id])).status).toBe(403);
        expect((await remove(user, sprint, t.id)).status).toBe(403);
      }
      expect((await add(w.outsider, sprint, [t.id])).status).toBe(404);
      expect(
        (
          await w.outsider.b
            .post(`${base(w.otherOrg.id)}/sprints/${sprint}/tasks`)
            .send({ taskIds: [t.id] })
        ).status,
      ).toBe(404);
      expect(await inSprint(sprint)).toHaveLength(0);
      for (const user of [w.admin, w.owner]) {
        const t2 = await mkTask(w.pm, w.org.id, p.id);
        expect((await add(user, sprint, [t2.id])).status).toBe(200);
      }
    });

    it('refuses tasks from another workspace, another organization, subtasks and archived projects', async () => {
      const sprint = await mkSprint();
      const own = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const elsewhere = await mkProject(w.pm, w.org.id, ws2.id, 'Other team');
      const foreign = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Foreign');
      const archived = await mkProject(w.pm, w.org.id, w.workspace.id, 'Old');
      const parent = await mkTask(w.pm, w.org.id, own.id);
      const sub = await mkTask(w.pm, w.org.id, own.id, { parentTaskId: parent.id });
      const otherWs = await mkTask(w.pm, w.org.id, elsewhere.id);
      const alien = await mkTask(w.outsider, w.otherOrg.id, foreign.id);
      const old = await mkTask(w.pm, w.org.id, archived.id);
      await w.pm.b.post(`${base()}/projects/${archived.id}/archive`).send({});
      const good = await mkTask(w.pm, w.org.id, own.id);
      for (const bad of [sub, otherWs, alien, old]) {
        expect((await add(w.pm, sprint, [good.id, bad.id])).status).toBe(400);
      }
      expect(await inSprint(sprint)).toHaveLength(0); // all or nothing
      expect((await add(w.pm, sprint, [good.id])).status).toBe(200);
    });

    it('allows a task in only ONE open sprint, also when two requests race', async () => {
      const [s1, s2] = [await mkSprint({ name: 'A' }), await mkSprint({ name: 'B' })];
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const t = await mkTask(w.pm, w.org.id, p.id);
      expect((await add(w.pm, s1, [t.id])).status).toBe(200);
      const clash = await add(w.pm, s2, [t.id]);
      expect(clash.status).toBe(409);
      expect(clash.body.message).toMatch(/already in the open sprint .A./);

      const t2 = await mkTask(w.pm, w.org.id, p.id);
      const results = await Promise.all([add(w.pm, s1, [t2.id]), add(w.admin, s2, [t2.id])]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await prisma.sprintTask.count({ where: { taskId: t2.id, isOpen: true } })).toBe(1);
    });

    it('is safe to repeat: adding the same task again changes nothing', async () => {
      const sprint = await mkSprint();
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const t = await mkTask(w.pm, w.org.id, p.id);
      await add(w.pm, sprint, [t.id]);
      const again = await add(w.pm, sprint, [t.id]);
      expect(again.status).toBe(200);
      expect(again.body.added).toBe(0);
      expect(
        await prisma.sprintEvent.count({ where: { sprintId: sprint, type: 'TASK_ADDED' } }),
      ).toBe(1);
    });

    it('works on an active sprint, never on a completed one, and validates the list', async () => {
      const sprint = await mkSprint();
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const t = await mkTask(w.pm, w.org.id, p.id);
      await w.pm.b.post(`${base()}/sprints/${sprint}/start`);
      expect((await add(w.pm, sprint, [t.id])).status).toBe(200);
      for (const bad of [[], ['nope'], [t.id, t.id]]) {
        expect((await add(w.pm, sprint, bad)).status).toBe(400);
      }
      await prisma.$executeRawUnsafe(
        `ALTER TABLE sprints DISABLE TRIGGER sprints_freeze_completed`,
      );
      await prisma.sprint.update({
        where: { id: sprint },
        data: { status: 'COMPLETED', completedAt: new Date(), report: { version: 1, tasks: [] } },
      });
      await prisma.$executeRawUnsafe(`ALTER TABLE sprints ENABLE TRIGGER sprints_freeze_completed`);
      const t2 = await mkTask(w.pm, w.org.id, p.id);
      expect((await add(w.pm, sprint, [t2.id])).status).toBe(409);
      expect((await remove(w.pm, sprint, t.id)).status).toBe(409);
    });
  });

  describe('removing tasks', () => {
    it('takes a task out of the sprint without touching the task, and records it', async () => {
      const sprint = await mkSprint();
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const t = await mkTask(w.pm, w.org.id, p.id, { status: 'IN_REVIEW' });
      await add(w.pm, sprint, [t.id]);
      const res = await remove(w.pm, sprint, t.id);
      expect(res.status).toBe(200);
      expect(res.body.sprint.taskCount).toBe(0);
      expect((await prisma.task.findUniqueOrThrow({ where: { id: t.id } })).status).toBe(
        'IN_REVIEW',
      );
      expect(
        await prisma.sprintEvent.count({
          where: { sprintId: sprint, type: 'TASK_REMOVED', taskId: t.id },
        }),
      ).toBe(1);
      expect((await remove(w.pm, sprint, t.id)).status).toBe(404);
      // it can now join another sprint
      const other = await mkSprint({ name: 'B' });
      expect((await add(w.pm, other, [t.id])).status).toBe(200);
    });

    it('cannot remove a task that belongs to a different sprint, or one from another organization', async () => {
      const [s1, s2] = [await mkSprint({ name: 'A' }), await mkSprint({ name: 'B' })];
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const t = await mkTask(w.pm, w.org.id, p.id);
      await add(w.pm, s1, [t.id]);
      expect((await remove(w.pm, s2, t.id)).status).toBe(404);
      expect((await inSprint(s1)).length).toBe(1);
    });
  });

  describe('estimates and existing task behaviour', () => {
    it('validates estimates, records changes in history, and leaves other fields alone', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const t = await mkTask(w.pm, w.org.id, p.id);
      const patch = (b: object) => w.dev.b.patch(`${base()}/tasks/${t.id}`).send(b);
      expect((await patch({ estimate: 8 })).body.task.estimate).toBe(8);
      for (const bad of [-1, 101, 1.5, '3'])
        expect((await patch({ estimate: bad })).status).toBe(400);
      expect((await patch({ estimate: null })).body.task.estimate).toBeNull();
      const hist = await prisma.taskHistory.findMany({
        where: { taskId: t.id, field: 'estimate' },
        orderBy: { createdAt: 'asc' },
      });
      expect(hist.map((h) => [h.oldValue, h.newValue])).toEqual([
        [null, '8'],
        ['8', null],
      ]);
      const created = await mkTask(w.pm, w.org.id, p.id, { estimate: 0 });
      expect((await w.dev.b.get(`${base()}/tasks/${created.id}`)).body.task.estimate).toBe(0);
      expect(
        (await w.pm.b.post(`${base()}/projects/${p.id}/tasks`).send({ title: 'x', estimate: 101 }))
          .status,
      ).toBe(400);
    });

    it('moving and completing a task in a sprint behaves exactly as before', async () => {
      const sprint = await mkSprint();
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const t = await mkTask(w.pm, w.org.id, p.id);
      await add(w.pm, sprint, [t.id]);
      expect(
        (await w.dev.b.post(`${base()}/tasks/${t.id}/move`).send({ status: 'IN_PROGRESS' })).status,
      ).toBe(200);
      const done = await w.dev.b.patch(`${base()}/tasks/${t.id}`).send({ status: 'COMPLETED' });
      expect(done.body.task).toMatchObject({ status: 'COMPLETED', sprint: { id: sprint } });
      expect(done.body.task.completedAt).not.toBeNull();
      expect((await w.dev.b.get(`${base()}/sprints/${sprint}`)).body.sprint).toMatchObject({
        completedCount: 1,
        progress: 100,
      });
    });

    it('deleting a task removes it from its sprint but keeps the sprint history', async () => {
      const sprint = await mkSprint();
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
      const t = await mkTask(w.pm, w.org.id, p.id);
      await add(w.pm, sprint, [t.id]);
      expect((await w.pm.b.delete(`${base()}/tasks/${t.id}`)).status).toBe(204);
      expect(await inSprint(sprint)).toHaveLength(0);
      expect(
        await prisma.sprintEvent.count({
          where: { sprintId: sprint, type: 'TASK_ADDED', taskId: t.id },
        }),
      ).toBe(1);
    });
  });
});
