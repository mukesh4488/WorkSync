import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import {
  API,
  buildWorld,
  isoDay,
  mkProject,
  mkTask,
  resetProjectData,
  World,
} from './project-helpers';
import { TestUser } from './org-helpers';

describe('Sprint completion, reports and stats (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let ws2: { id: string };
  let project: { id: string; key: string };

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
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
  });

  const base = (orgId = w.org.id) => `${API}/organizations/${orgId}`;
  const mkSprint = async (over: Record<string, unknown> = {}) => {
    const res = await w.pm.b.post(`${base()}/sprints`).send({
      workspaceId: w.workspace.id,
      name: 'Sprint 1',
      startDate: isoDay(-2),
      endDate: isoDay(4),
      ...over,
    });
    expect(res.status).toBe(201);
    return res.body.sprint.id as string;
  };
  const run = async (id: string, tasks: string[] = []) => {
    if (tasks.length)
      expect(
        (await w.pm.b.post(`${base()}/sprints/${id}/tasks`).send({ taskIds: tasks })).status,
      ).toBe(200);
    expect((await w.pm.b.post(`${base()}/sprints/${id}/start`)).status).toBe(200);
  };
  const complete = (user: TestUser, id: string, carryOverTo: string | null = null) =>
    user.b.post(`${base()}/sprints/${id}/complete`).send({ carryOverTo });
  const task = (body: Record<string, unknown> = {}) => mkTask(w.pm, w.org.id, project.id, body);

  describe('completing with carry-over', () => {
    it('closes each task with the right outcome, carries unfinished work on and freezes a report', async () => {
      const [a, b] = [
        await mkSprint({ name: 'A' }),
        await mkSprint({ name: 'B', startDate: isoDay(5), endDate: isoDay(18) }),
      ];
      const done = await task({ title: 'Done', status: 'COMPLETED', estimate: 3 });
      const doing = await task({ title: 'Doing', status: 'IN_PROGRESS', estimate: 5 });
      const todo = await task({ title: 'Todo', status: 'TODO' });
      const gone = await task({ title: 'Cancelled', status: 'CANCELLED', estimate: 8 });
      await run(a, [done.id, doing.id, todo.id, gone.id]);

      const res = await complete(w.pm, a, b);
      expect(res.status).toBe(200);
      expect(res.body.sprint).toMatchObject({
        status: 'COMPLETED',
        taskCount: 4,
        completedCount: 1,
      });

      const rows = await prisma.sprintTask.findMany({ where: { sprintId: a } });
      const outcome = (id: string) => rows.find((r) => r.taskId === id)!;
      expect(outcome(done.id)).toMatchObject({ isOpen: false, outcome: 'DONE' });
      expect(outcome(doing.id)).toMatchObject({ isOpen: false, outcome: 'CARRIED_OVER' });
      expect(outcome(todo.id)).toMatchObject({ isOpen: false, outcome: 'CARRIED_OVER' });
      expect(outcome(gone.id)).toMatchObject({ isOpen: false, outcome: 'DROPPED' });

      // the unfinished tasks are now in B, still with their own status
      const inB = await prisma.sprintTask.findMany({
        where: { sprintId: b, isOpen: true },
        include: { task: true },
      });
      expect(inB.map((r) => r.task.title).sort()).toEqual(['Doing', 'Todo']);
      expect(inB.find((r) => r.task.title === 'Doing')!.task.status).toBe('IN_PROGRESS');
      expect(await prisma.task.findUniqueOrThrow({ where: { id: done.id } })).toMatchObject({
        status: 'COMPLETED',
      });

      const { report } = (await w.viewer.b.get(`${base()}/sprints/${a}/report`)).body;
      expect(report).toMatchObject({
        version: 1,
        unit: 'points',
        carriedOverTo: { id: b, name: 'B' },
        scope: { atEnd: 4 },
        totals: { completed: 1, carriedOver: 2, dropped: 1, points: { planned: 8, completed: 3 } },
      });
      expect(report.tasks.map((t: { key: string }) => t.key)).toEqual(
        [...report.tasks.map((t: { key: string }) => t.key)].sort((x: string, y: string) =>
          x.localeCompare(y, undefined, { numeric: true }),
        ),
      );
      expect(report.tasks.find((t: { title: string }) => t.title === 'Done')).toMatchObject({
        outcome: 'DONE',
        estimate: 3,
      });

      const events = await prisma.sprintEvent.findMany({ where: { sprintId: a } });
      expect(events.filter((e) => e.type === 'TASK_CARRIED_OVER')).toHaveLength(2);
      expect(events.filter((e) => e.type === 'COMPLETED')).toHaveLength(1);
      const added = await prisma.sprintEvent.findMany({
        where: { sprintId: b, type: 'TASK_ADDED' },
      });
      expect(added).toHaveLength(2);
      expect(added[0]!.metadata).toMatchObject({ carriedOverFrom: 'A' });
      await new Promise((r) => setTimeout(r, 50));
      expect(
        await prisma.auditLog.count({ where: { action: 'sprint.completed', targetId: a } }),
      ).toBe(1);

      // sprint B can be started afterwards (A no longer holds the active slot)
      expect((await w.pm.b.post(`${base()}/sprints/${b}/start`)).status).toBe(200);
    });

    it('sends unfinished work back to the backlog when no sprint is chosen', async () => {
      const a = await mkSprint();
      const doing = await task({ status: 'IN_PROGRESS' });
      const done = await task({ status: 'COMPLETED' });
      await run(a, [doing.id, done.id]);
      expect((await complete(w.pm, a, null)).status).toBe(200);
      const backlog = (await w.dev.b.get(`${base()}/tasks?sprintId=none`)).body.items.map(
        (t: { id: string }) => t.id,
      );
      expect(backlog).toContain(doing.id);
      expect(
        (await prisma.sprintTask.findFirstOrThrow({ where: { taskId: doing.id } })).outcome,
      ).toBe('DROPPED');
      // and a task can be planned into a new sprint again, with its history kept in the old one
      const next = await mkSprint({ name: 'Next', startDate: isoDay(5), endDate: isoDay(9) });
      expect(
        (await w.pm.b.post(`${base()}/sprints/${next}/tasks`).send({ taskIds: [doing.id] })).status,
      ).toBe(200);
      expect(await prisma.sprintTask.count({ where: { taskId: doing.id } })).toBe(2);
    });

    it('records what was added and removed after the sprint started', async () => {
      const a = await mkSprint();
      const [t1, t2, t3] = [
        await task({ status: 'TODO' }),
        await task({ status: 'TODO' }),
        await task({ status: 'TODO' }),
      ];
      await run(a, [t1.id, t2.id]);
      await w.pm.b.post(`${base()}/sprints/${a}/tasks`).send({ taskIds: [t3.id] });
      await w.pm.b.delete(`${base()}/sprints/${a}/tasks/${t1.id}`);
      await complete(w.pm, a);
      expect((await w.pm.b.get(`${base()}/sprints/${a}/report`)).body.report.scope).toEqual({
        atStart: 2,
        added: 1,
        removed: 1,
        atEnd: 2,
      });
    });

    it('completes an empty sprint', async () => {
      const a = await mkSprint();
      await run(a);
      const res = await complete(w.pm, a);
      expect(res.status).toBe(200);
      expect((await w.pm.b.get(`${base()}/sprints/${a}/report`)).body.report).toMatchObject({
        unit: 'tasks',
        totals: { completed: 0, carriedOver: 0, dropped: 0 },
      });
    });
  });

  describe('rules', () => {
    it('needs a choice, and only accepts a planned sprint of the same workspace and organization', async () => {
      const a = await mkSprint({ name: 'A' });
      const active2 = await mkSprint({ name: 'Other active', workspaceId: ws2.id });
      await w.pm.b.post(`${base()}/sprints/${active2}/start`);
      const otherWs = await mkSprint({ name: 'Other ws', workspaceId: ws2.id });
      const foreign = (
        await w.outsider.b.post(`${base(w.otherOrg.id)}/sprints`).send({
          workspaceId: w.otherWorkspace.id,
          name: 'Foreign',
          startDate: isoDay(5),
          endDate: isoDay(9),
        })
      ).body.sprint.id as string;
      await run(a, [(await task({ status: 'TODO' })).id]);
      expect((await w.pm.b.post(`${base()}/sprints/${a}/complete`).send({})).status).toBe(400);
      expect((await complete(w.pm, a, a)).status).toBe(400);
      expect((await complete(w.pm, a, otherWs)).status).toBe(400);
      expect((await complete(w.pm, a, foreign)).status).toBe(400);
      expect((await complete(w.pm, a, active2)).status).toBe(400); // not in this workspace
      expect((await complete(w.pm, a, '00000000-0000-4000-8000-000000000000')).status).toBe(400);
      expect((await prisma.sprint.findUniqueOrThrow({ where: { id: a } })).status).toBe('ACTIVE');
      expect(await prisma.sprintTask.count({ where: { isOpen: false } })).toBe(0); // nothing half-done
    });

    it('refuses a carry-over into a sprint that is not planned', async () => {
      const a = await mkSprint({ name: 'A' });
      const done = await mkSprint({ name: 'Old', startDate: isoDay(-20), endDate: isoDay(-10) });
      await run(done);
      await complete(w.pm, done); // completed
      await run(a);
      expect((await complete(w.pm, a, done)).status).toBe(409);
    });

    it('only completes an active sprint, and only once', async () => {
      const planned = await mkSprint();
      expect((await complete(w.pm, planned)).status).toBe(409);
      await run(planned);
      expect((await complete(w.pm, planned)).status).toBe(200);
      expect((await complete(w.pm, planned)).status).toBe(409);
    });

    it('is permission-checked and tenant-isolated', async () => {
      const a = await mkSprint();
      await run(a);
      for (const u of [w.dev, w.member, w.viewer]) expect((await complete(u, a)).status).toBe(403);
      expect((await complete(w.outsider, a)).status).toBe(404);
      expect(
        (
          await w.outsider.b
            .post(`${base(w.otherOrg.id)}/sprints/${a}/complete`)
            .send({ carryOverTo: null })
        ).status,
      ).toBe(404);
      for (const path of ['stats', 'report', 'history']) {
        expect((await w.outsider.b.get(`${base()}/sprints/${a}/${path}`)).status).toBe(404);
        expect((await w.outsider.b.get(`${base(w.otherOrg.id)}/sprints/${a}/${path}`)).status).toBe(
          404,
        );
      }
      expect((await prisma.sprint.findUniqueOrThrow({ where: { id: a } })).status).toBe('ACTIVE');
      expect((await complete(w.admin, a)).status).toBe(200);
    });

    it('lets only ONE of several simultaneous completions win, and carries each task over once', async () => {
      const [a, b] = [
        await mkSprint({ name: 'A' }),
        await mkSprint({ name: 'B', startDate: isoDay(5), endDate: isoDay(9) }),
      ];
      const ts = [
        await task({ status: 'TODO' }),
        await task({ status: 'IN_PROGRESS' }),
        await task({ status: 'COMPLETED' }),
      ];
      await run(
        a,
        ts.map((t) => t.id),
      );
      const results = await Promise.all([
        complete(w.pm, a, b),
        complete(w.admin, a, b),
        complete(w.owner, a, null),
        complete(w.pm, a, b),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
      expect(await prisma.sprintEvent.count({ where: { sprintId: a, type: 'COMPLETED' } })).toBe(1);
      expect(
        await prisma.sprintTask.count({
          where: { taskId: { in: ts.map((t) => t.id) }, isOpen: true },
        }),
      ).toBeLessThanOrEqual(2);
      expect(await prisma.sprintTask.count({ where: { sprintId: a, isOpen: true } })).toBe(0);
    });

    it('cannot complete into a sprint that is deleted at the same moment without leaving a mess', async () => {
      const [a, b] = [
        await mkSprint({ name: 'A' }),
        await mkSprint({ name: 'B', startDate: isoDay(5), endDate: isoDay(9) }),
      ];
      await run(a, [(await task({ status: 'TODO' })).id]);
      const [c, d] = await Promise.all([
        complete(w.pm, a, b),
        w.pm.b.delete(`${base()}/sprints/${b}`),
      ]);
      const sprintA = await prisma.sprint.findUniqueOrThrow({ where: { id: a } });
      if (c.status === 200) {
        expect(d.status).toBe(409); // B had tasks or was gone: deletion cannot succeed after the move
        expect(await prisma.sprintTask.count({ where: { sprintId: b, isOpen: true } })).toBe(1);
      } else {
        expect(sprintA.status).toBe('ACTIVE');
        expect(await prisma.sprintTask.count({ where: { sprintId: a, isOpen: false } })).toBe(0);
      }
    });
  });

  describe('frozen reports', () => {
    it('does not change when tasks are edited, reopened, moved or deleted afterwards', async () => {
      const a = await mkSprint();
      const t1 = await task({ title: 'One', status: 'COMPLETED', estimate: 2 });
      const t2 = await task({ title: 'Two', status: 'TODO', estimate: 3 });
      await run(a, [t1.id, t2.id]);
      await complete(w.pm, a, null);
      const before = (await w.pm.b.get(`${base()}/sprints/${a}/report`)).body.report;
      const dtoBefore = (await w.pm.b.get(`${base()}/sprints/${a}`)).body.sprint;

      await w.pm.b
        .patch(`${base()}/tasks/${t1.id}`)
        .send({ status: 'TODO', title: 'Renamed', estimate: 99 });
      await w.pm.b.patch(`${base()}/tasks/${t2.id}`).send({ status: 'COMPLETED' });
      await w.pm.b.delete(`${base()}/tasks/${t2.id}`);

      expect((await w.pm.b.get(`${base()}/sprints/${a}/report`)).body.report).toEqual(before);
      expect((await w.pm.b.get(`${base()}/sprints/${a}`)).body.sprint).toEqual(dtoBefore);
      const stats = (await w.pm.b.get(`${base()}/sprints/${a}/stats`)).body.stats;
      expect(stats).toMatchObject({ total: 2, completed: 1, overdue: 0 });
    });

    it('is refused by the database itself, not just by the API', async () => {
      const a = await mkSprint();
      await run(a, [(await task({ status: 'COMPLETED' })).id]);
      await complete(w.pm, a);
      await expect(
        prisma.sprint.update({ where: { id: a }, data: { name: 'Rewrite' } }),
      ).rejects.toThrow();
      await expect(
        prisma.sprint.update({ where: { id: a }, data: { report: {} } }),
      ).rejects.toThrow();
      await expect(
        prisma.sprintTask.updateMany({ where: { sprintId: a }, data: { outcome: 'DROPPED' } }),
      ).rejects.toThrow();
      expect((await w.pm.b.patch(`${base()}/sprints/${a}`).send({ name: 'x' })).status).toBe(409);
      expect((await w.pm.b.delete(`${base()}/sprints/${a}`)).status).toBe(409);
    });

    it('is only available once completed', async () => {
      const a = await mkSprint();
      expect((await w.pm.b.get(`${base()}/sprints/${a}/report`)).status).toBe(409);
      await run(a);
      expect((await w.pm.b.get(`${base()}/sprints/${a}/report`)).status).toBe(409);
    });
  });

  describe('stats', () => {
    it('computes live numbers, points, overdue work, days and a burndown for an active sprint', async () => {
      const a = await mkSprint();
      const t1 = await task({ status: 'COMPLETED', estimate: 3 });
      const t2 = await task({ status: 'IN_PROGRESS', estimate: 5, dueDate: isoDay(-1) });
      const t3 = await task({ status: 'TODO' });
      const t4 = await task({ status: 'CANCELLED', estimate: 13 });
      await run(a, [t1.id, t2.id, t3.id, t4.id]);
      const s = (await w.viewer.b.get(`${base()}/sprints/${a}/stats`)).body.stats;
      expect(s).toMatchObject({
        total: 4,
        completed: 1,
        cancelled: 1,
        remaining: 2,
        overdue: 1,
        unit: 'points',
        points: { total: 8, completed: 3, remaining: 5, unestimatedTasks: 1 },
        days: { total: 7, elapsed: 3, remaining: 4 },
      });
      expect(s.byStatus).toMatchObject({ COMPLETED: 1, IN_PROGRESS: 1, TODO: 1, CANCELLED: 1 });
      expect(s.burndown).toHaveLength(7);
      expect(s.burndown[2]).toMatchObject({ date: isoDay(0), remaining: 5, scope: 8 });
      expect(s.burndown[3]).toMatchObject({ remaining: null, scope: null });
      // finishing work moves today's point
      await w.pm.b.patch(`${base()}/tasks/${t2.id}`).send({ status: 'COMPLETED' });
      expect(
        (await w.pm.b.get(`${base()}/sprints/${a}/stats`)).body.stats.burndown[2],
      ).toMatchObject({ remaining: 0, scope: 8 });
    });

    it('counts tasks when nothing is estimated, and has no burndown before the sprint starts', async () => {
      const a = await mkSprint();
      const t = await task({ status: 'TODO' });
      await w.pm.b.post(`${base()}/sprints/${a}/tasks`).send({ taskIds: [t.id] });
      let s = (await w.pm.b.get(`${base()}/sprints/${a}/stats`)).body.stats;
      expect(s).toMatchObject({ unit: 'tasks', total: 1, burndown: [] });
      await w.pm.b.post(`${base()}/sprints/${a}/start`);
      s = (await w.pm.b.get(`${base()}/sprints/${a}/stats`)).body.stats;
      expect(s.burndown[2]).toMatchObject({ remaining: 1, scope: 1 });
    });

    it('reads a completed sprint from its frozen report', async () => {
      const a = await mkSprint();
      await run(a, [
        (await task({ status: 'COMPLETED', estimate: 5 })).id,
        (await task({ status: 'TODO', estimate: 2 })).id,
      ]);
      await complete(w.pm, a);
      const s = (await w.pm.b.get(`${base()}/sprints/${a}/stats`)).body.stats;
      expect(s).toMatchObject({
        total: 2,
        completed: 1,
        remaining: 1,
        unit: 'points',
        points: { total: 7, completed: 5, remaining: 2 },
        days: { remaining: 0 },
      });
    });
  });

  describe('history and velocity', () => {
    it('lists what happened, newest first, with who did it', async () => {
      const a = await mkSprint();
      const t = await task({ title: 'Tracked', estimate: 2 });
      await run(a, [t.id]);
      await w.pm.b.delete(`${base()}/sprints/${a}/tasks/${t.id}`);
      const events = (await w.viewer.b.get(`${base()}/sprints/${a}/history`)).body.events;
      expect(events.map((e: { type: string }) => e.type)).toEqual([
        'TASK_REMOVED',
        'STARTED',
        'TASK_ADDED',
        'CREATED',
      ]);
      expect(events[0]).toMatchObject({
        taskId: t.id,
        actor: { id: w.pm.id },
        metadata: { title: 'Tracked', estimate: 2 },
      });
    });

    it('shows the last completed sprints oldest first, per workspace, never other organizations', async () => {
      const a = await mkSprint({ name: 'A' });
      await run(a, [
        (await task({ status: 'COMPLETED', estimate: 5 })).id,
        (await task({ status: 'TODO', estimate: 3 })).id,
      ]);
      await complete(w.pm, a);
      const b = await mkSprint({ name: 'B' });
      await run(b, [(await task({ status: 'COMPLETED' })).id]);
      await complete(w.pm, b);
      const c = await mkSprint({ name: 'C', workspaceId: ws2.id });
      await w.pm.b.post(`${base()}/sprints/${c}/start`);
      await complete(w.pm, c);
      const fo = base(w.otherOrg.id);
      const foreignId = (
        await w.outsider.b.post(`${fo}/sprints`).send({
          workspaceId: w.otherWorkspace.id,
          name: 'Foreign',
          startDate: isoDay(-2),
          endDate: isoDay(4),
        })
      ).body.sprint.id as string;
      expect((await w.outsider.b.post(`${fo}/sprints/${foreignId}/start`)).status).toBe(200);
      expect(
        (await w.outsider.b.post(`${fo}/sprints/${foreignId}/complete`).send({ carryOverTo: null }))
          .status,
      ).toBe(200);

      const all = (await w.viewer.b.get(`${base()}/sprints/velocity`)).body.velocity;
      expect(all.map((v: { name: string }) => v.name)).toEqual(['A', 'B', 'C']);
      expect(all[0]).toMatchObject({ unit: 'points', committed: 8, completed: 5 });
      expect(all[1]).toMatchObject({ unit: 'tasks', committed: 1, completed: 1 });
      const one = (await w.viewer.b.get(`${base()}/sprints/velocity?workspaceId=${ws2.id}`)).body
        .velocity;
      expect(one.map((v: { name: string }) => v.name)).toEqual(['C']);
      expect((await w.outsider.b.get(`${base()}/sprints/velocity`)).status).toBe(404);
    });
  });
});
