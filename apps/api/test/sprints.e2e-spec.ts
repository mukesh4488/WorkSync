import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, resetProjectData, World } from './project-helpers';
import { TestUser } from './org-helpers';

type Sprint = {
  id: string;
  name: string;
  status: string;
  goal: string | null;
  startDate: string;
  endDate: string;
  taskCount: number;
  completedCount: number;
  progress: number | null;
};

describe('Sprints (e2e)', () => {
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

  const url = (orgId = w.org.id) => `${API}/organizations/${orgId}/sprints`;
  const body = (over: Record<string, unknown> = {}) => ({
    workspaceId: w.workspace.id,
    name: 'Sprint 1',
    goal: 'Ship the thing',
    startDate: '2026-12-07',
    endDate: '2026-12-20',
    ...over,
  });
  const create = (user: TestUser, over: Record<string, unknown> = {}, orgId = w.org.id) =>
    user.b.post(url(orgId)).send(body(over));
  const mk = async (over: Record<string, unknown> = {}, user = w.pm) => {
    const res = await create(user, over);
    expect(res.status).toBe(201);
    return res.body.sprint as Sprint;
  };
  const start = (user: TestUser, id: string) => user.b.post(`${url()}/${id}/start`);
  const asCompleted = (id: string, report: object = { version: 1, tasks: [] }) =>
    prisma.sprint.update({
      where: { id },
      data: { status: 'COMPLETED', startedAt: new Date(), completedAt: new Date(), report },
    });

  describe('who may do what', () => {
    it('lets Project Managers, Admins and Owners plan sprints', async () => {
      for (const [i, user] of [w.pm, w.admin, w.owner].entries()) {
        const res = await create(user, { name: `Sprint ${i}` });
        expect(res.status).toBe(201);
        expect(res.body.sprint).toMatchObject({
          name: `Sprint ${i}`,
          status: 'PLANNED',
          goal: 'Ship the thing',
          startDate: '2026-12-07',
          endDate: '2026-12-20',
          taskCount: 0,
          progress: null,
          createdBy: { id: user.id },
        });
      }
    });

    it('refuses Developers, Members and Viewers on every write route (403), but lets them read', async () => {
      const s = await mk();
      for (const user of [w.dev, w.member, w.viewer]) {
        const statuses = (
          await Promise.all([
            create(user, { name: 'Nope' }),
            user.b.patch(`${url()}/${s.id}`).send({ name: 'Hacked' }),
            user.b.delete(`${url()}/${s.id}`),
            start(user, s.id),
          ])
        ).map((r) => r.status);
        expect(statuses).toEqual([403, 403, 403, 403]);
        expect((await user.b.get(url())).body.sprints.map((x: Sprint) => x.id)).toEqual([s.id]);
        expect((await user.b.get(`${url()}/${s.id}`)).status).toBe(200);
      }
      const after = await prisma.sprint.findUniqueOrThrow({ where: { id: s.id } });
      expect(after).toMatchObject({ name: 'Sprint 1', status: 'PLANNED' });
    });

    it('shows nothing to outsiders: 404 everywhere, also through their own organization URL', async () => {
      const s = await mk();
      const mine = await create(
        w.outsider,
        { workspaceId: w.otherWorkspace.id, name: 'Theirs' },
        w.otherOrg.id,
      );
      expect(mine.status).toBe(201);
      const probes = [
        w.outsider.b.get(url()),
        w.outsider.b.get(`${url()}/${s.id}`),
        create(w.outsider),
        w.outsider.b.patch(`${url()}/${s.id}`).send({ name: 'x' }),
        w.outsider.b.delete(`${url()}/${s.id}`),
        start(w.outsider, s.id),
        w.outsider.b.get(`${url(w.otherOrg.id)}/${s.id}`),
        w.outsider.b.patch(`${url(w.otherOrg.id)}/${s.id}`).send({ name: 'x' }),
        w.outsider.b.delete(`${url(w.otherOrg.id)}/${s.id}`),
        w.outsider.b.post(`${url(w.otherOrg.id)}/${s.id}/start`),
      ];
      expect((await Promise.all(probes)).map((r) => r.status)).toEqual([
        404, 404, 404, 404, 404, 404, 404, 404, 404, 404,
      ]);
      expect(
        (await w.outsider.b.get(url(w.otherOrg.id))).body.sprints.map((x: Sprint) => x.id),
      ).toEqual([mine.body.sprint.id]);
      expect(await prisma.sprint.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({
        status: 'PLANNED',
      });
    });

    it('answers a missing id exactly like another organization’s id', async () => {
      const s = await mk();
      const foreign = await w.outsider.b.get(`${url(w.otherOrg.id)}/${s.id}`);
      const missing = await w.outsider.b.get(
        `${url(w.otherOrg.id)}/00000000-0000-4000-8000-000000000000`,
      );
      expect(foreign.status).toBe(404);
      expect(foreign.body.message).toEqual(missing.body.message);
    });
  });

  describe('creating', () => {
    it('validates everything', async () => {
      const bad = [
        { name: '   ' },
        { name: 'x'.repeat(81) },
        { goal: 'x'.repeat(501) },
        { endDate: '2026-12-06' },
        { endDate: '2027-06-01' },
        { startDate: 'tomorrow' },
        { workspaceId: 'nope' },
      ];
      for (const over of bad) expect((await create(w.pm, over)).status).toBe(400);
      expect(
        (await w.pm.b.post(url()).send({ name: 'No dates', workspaceId: w.workspace.id })).status,
      ).toBe(400);
      expect(await prisma.sprint.count()).toBe(0);
    });

    it('refuses another organization’s workspace', async () => {
      expect((await create(w.pm, { workspaceId: w.otherWorkspace.id })).status).toBe(400);
      expect(await prisma.sprint.count()).toBe(0);
    });

    it('keeps names unique per workspace, ignoring capitals and spaces', async () => {
      await mk({ name: 'Alpha Sprint' });
      expect((await create(w.pm, { name: '  alpha   SPRINT ' })).status).toBe(409);
      expect((await create(w.pm, { name: 'Alpha Sprint', workspaceId: ws2.id })).status).toBe(201);
      expect(await prisma.sprint.count()).toBe(2);
    });

    it('writes a history entry and an audit entry', async () => {
      const s = await mk();
      const events = await prisma.sprintEvent.findMany({ where: { sprintId: s.id } });
      expect(events.map((e) => e.type)).toEqual(['CREATED']);
      expect(events[0]!.actorId).toBe(w.pm.id);
      await new Promise((r) => setTimeout(r, 50));
      expect(
        await prisma.auditLog.count({ where: { action: 'sprint.created', targetId: s.id } }),
      ).toBe(1);
    });

    it('accepts a one-day sprint, no goal, and trims text', async () => {
      const res = await create(w.pm, { name: '  Quick one ', goal: null, endDate: '2026-12-07' });
      expect(res.status).toBe(201);
      expect(res.body.sprint).toMatchObject({ name: 'Quick one', goal: null });
    });
  });

  describe('reading', () => {
    it('lists newest first and filters by workspace and status', async () => {
      const a = await mk({ name: 'A', startDate: '2026-11-01', endDate: '2026-11-14' });
      const b = await mk({ name: 'B', startDate: '2026-12-07', endDate: '2026-12-20' });
      const c = await mk({ name: 'C', workspaceId: ws2.id });
      await start(w.pm, a.id);
      const all = (await w.dev.b.get(url())).body.sprints.map((x: Sprint) => x.name);
      expect(all).toHaveLength(3);
      expect(all.indexOf('B')).toBeLessThan(all.indexOf('A'));
      const ids = async (q: string) =>
        (await w.dev.b.get(`${url()}?${q}`)).body.sprints.map((x: Sprint) => x.id).sort();
      expect(await ids(`workspaceId=${ws2.id}`)).toEqual([c.id]);
      expect(await ids('status=ACTIVE')).toEqual([a.id]);
      expect(await ids(`workspaceId=${w.workspace.id}&status=PLANNED`)).toEqual([b.id]);
      expect((await w.dev.b.get(`${url()}?status=BOGUS`)).status).toBe(400);
    });

    it('counts tasks live for open sprints, from the tasks themselves', async () => {
      const s = await mk();
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Counting');
      const mkTask = (n: number, status: 'TODO' | 'COMPLETED' | 'CANCELLED') =>
        prisma.task.create({
          data: {
            organizationId: w.org.id,
            projectId: project.id,
            number: n,
            title: `T${n}`,
            status,
            position: n,
            createdById: w.pm.id,
          },
        });
      const tasks = [
        await mkTask(1, 'COMPLETED'),
        await mkTask(2, 'TODO'),
        await mkTask(3, 'CANCELLED'),
      ];
      for (const t of tasks) {
        await prisma.sprintTask.create({
          data: { sprintId: s.id, taskId: t.id, organizationId: w.org.id, addedById: w.pm.id },
        });
      }
      let got = (await w.dev.b.get(`${url()}/${s.id}`)).body.sprint as Sprint;
      expect(got).toMatchObject({ taskCount: 3, completedCount: 1, progress: 50 }); // cancelled tasks are not counted
      await prisma.task.update({ where: { id: tasks[1]!.id }, data: { status: 'COMPLETED' } });
      got = (await w.dev.b.get(`${url()}/${s.id}`)).body.sprint;
      expect(got).toMatchObject({ completedCount: 2, progress: 100 }); // follows the task, nothing to sync
    });

    it('reads a completed sprint’s numbers from its frozen report', async () => {
      const s = await mk();
      await asCompleted(s.id, {
        version: 1,
        tasks: [
          { taskId: 'a', status: 'COMPLETED', outcome: 'DONE' },
          { taskId: 'b', status: 'IN_PROGRESS', outcome: 'DROPPED' },
        ],
      });
      expect((await w.dev.b.get(`${url()}/${s.id}`)).body.sprint).toMatchObject({
        status: 'COMPLETED',
        taskCount: 2,
        completedCount: 1,
        progress: 50,
      });
    });
  });

  describe('changing', () => {
    it('renames, sets the goal and moves the dates of a planned and of a running sprint', async () => {
      const s = await mk();
      const res = await w.pm.b
        .patch(`${url()}/${s.id}`)
        .send({ name: 'Renamed', goal: null, endDate: '2026-12-27' });
      expect(res.status).toBe(200);
      expect(res.body.sprint).toMatchObject({
        name: 'Renamed',
        goal: null,
        endDate: '2026-12-27',
        startDate: '2026-12-07',
      });
      await start(w.admin, s.id);
      const again = await w.admin.b.patch(`${url()}/${s.id}`).send({ endDate: '2026-12-31' });
      expect(again.status).toBe(200);
      expect(again.body.sprint.endDate).toBe('2026-12-31');
    });

    it('checks the dates against the stored ones when only one is sent', async () => {
      const s = await mk();
      expect(
        (await w.pm.b.patch(`${url()}/${s.id}`).send({ startDate: '2026-12-25' })).status,
      ).toBe(400);
      expect((await w.pm.b.patch(`${url()}/${s.id}`).send({ endDate: '2026-12-01' })).status).toBe(
        400,
      );
      expect((await w.pm.b.patch(`${url()}/${s.id}`).send({ endDate: '2027-12-01' })).status).toBe(
        400,
      );
      expect(await prisma.sprint.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({
        name: 'Sprint 1',
      });
    });

    it('refuses name clashes and attempts to set the status, workspace or report', async () => {
      await mk({ name: 'Other' });
      const s = await mk();
      expect((await w.pm.b.patch(`${url()}/${s.id}`).send({ name: 'OTHER' })).status).toBe(409);
      for (const field of [
        { status: 'COMPLETED' },
        { workspaceId: ws2.id },
        { report: {} },
        { startedAt: '2026-01-01' },
      ]) {
        expect((await w.pm.b.patch(`${url()}/${s.id}`).send(field)).status).toBe(400);
      }
      expect((await w.pm.b.patch(`${url()}/${s.id}`).send({})).status).toBe(400);
      expect(await prisma.sprint.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({
        status: 'PLANNED',
      });
    });

    it('never changes a completed sprint', async () => {
      const s = await mk();
      await start(w.pm, s.id);
      await asCompleted(s.id).catch(() => undefined);
      await prisma.$executeRawUnsafe(
        `ALTER TABLE sprints DISABLE TRIGGER sprints_freeze_completed`,
      );
      try {
        await prisma.sprint.update({
          where: { id: s.id },
          data: { status: 'COMPLETED', completedAt: new Date(), report: { version: 1, tasks: [] } },
        });
      } finally {
        await prisma.$executeRawUnsafe(
          `ALTER TABLE sprints ENABLE TRIGGER sprints_freeze_completed`,
        );
      }
      expect(
        (await w.pm.b.patch(`${url()}/${s.id}`).send({ name: 'Rewrite history' })).status,
      ).toBe(409);
      expect((await w.pm.b.delete(`${url()}/${s.id}`)).status).toBe(409);
      expect((await start(w.pm, s.id)).status).toBe(409);
      expect((await prisma.sprint.findUniqueOrThrow({ where: { id: s.id } })).name).toBe(
        'Sprint 1',
      );
    });

    it('audits changes', async () => {
      const s = await mk();
      await w.pm.b.patch(`${url()}/${s.id}`).send({ name: 'Audited' });
      await new Promise((r) => setTimeout(r, 50));
      const log = await prisma.auditLog.findFirst({
        where: { action: 'sprint.updated', targetId: s.id },
      });
      expect(log?.actorId).toBe(w.pm.id);
    });
  });

  describe('deleting', () => {
    it('deletes a planned sprint and its history but never the tasks', async () => {
      const s = await mk();
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Keep tasks');
      const task = await prisma.task.create({
        data: {
          organizationId: w.org.id,
          projectId: project.id,
          number: 1,
          title: 'Stay',
          position: 1,
          createdById: w.pm.id,
        },
      });
      await prisma.sprintTask.create({
        data: { sprintId: s.id, taskId: task.id, organizationId: w.org.id, addedById: w.pm.id },
      });
      expect((await w.pm.b.delete(`${url()}/${s.id}`)).status).toBe(204);
      expect(await prisma.sprint.count()).toBe(0);
      expect(await prisma.sprintTask.count()).toBe(0);
      expect(await prisma.sprintEvent.count({ where: { sprintId: s.id } })).toBe(0);
      expect(await prisma.task.count({ where: { id: task.id } })).toBe(1);
      expect((await w.pm.b.delete(`${url()}/${s.id}`)).status).toBe(404);
    });

    it('refuses to delete an active sprint', async () => {
      const s = await mk();
      await start(w.pm, s.id);
      expect((await w.pm.b.delete(`${url()}/${s.id}`)).status).toBe(409);
      expect(await prisma.sprint.count()).toBe(1);
    });
  });

  describe('starting', () => {
    it('starts a planned sprint, records it, and refuses a second start', async () => {
      const s = await mk();
      const res = await start(w.pm, s.id);
      expect(res.status).toBe(200);
      expect(res.body.sprint.status).toBe('ACTIVE');
      expect(res.body.sprint.startedAt).not.toBeNull();
      expect((await start(w.pm, s.id)).status).toBe(409);
      const events = await prisma.sprintEvent.findMany({
        where: { sprintId: s.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(events.map((e) => e.type)).toEqual(['CREATED', 'STARTED']);
    });

    it('allows only ONE active sprint per workspace, also when started at the same moment', async () => {
      const [a, b] = [await mk({ name: 'A' }), await mk({ name: 'B' })];
      const results = await Promise.all([start(w.pm, a.id), start(w.admin, b.id)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(
        await prisma.sprint.count({ where: { workspaceId: w.workspace.id, status: 'ACTIVE' } }),
      ).toBe(1);
    });

    it('lets a double click start the same sprint only once', async () => {
      const s = await mk();
      const results = await Promise.all([start(w.pm, s.id), start(w.pm, s.id), start(w.pm, s.id)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect(await prisma.sprintEvent.count({ where: { sprintId: s.id, type: 'STARTED' } })).toBe(
        1,
      );
    });

    it('keeps workspaces independent: each can have its own active sprint', async () => {
      const [a, b] = [await mk({ name: 'A' }), await mk({ name: 'B', workspaceId: ws2.id })];
      expect((await start(w.pm, a.id)).status).toBe(200);
      expect((await start(w.pm, b.id)).status).toBe(200);
    });

    it('explains the one-active rule', async () => {
      const [a, b] = [await mk({ name: 'A' }), await mk({ name: 'B' })];
      await start(w.pm, a.id);
      const res = await start(w.pm, b.id);
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/already active/);
      expect((await prisma.sprint.findUniqueOrThrow({ where: { id: b.id } })).status).toBe(
        'PLANNED',
      );
    });
  });
});
