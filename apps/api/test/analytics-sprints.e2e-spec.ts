import type { INestApplication } from '@nestjs/common';
import type { SprintAnalyticsDto, SprintAnalyticsRow } from '@worksync/shared';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

const FROM = '2026-12-01';
const TO = '2026-12-07';

/** Sprint analytics (Phase 12, slice 2): every number is compared with the records themselves. */
describe('Sprint analytics API (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let ws2: { id: string };
  let a: { id: string }; // project A, workspace 1
  let b: { id: string }; // project B, workspace 1
  let c: { id: string }; // project C, workspace 2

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
    await prisma.workspace.deleteMany({ where: { slug: { startsWith: 'second-' } } });
    ws2 = await prisma.workspace.create({
      data: {
        organizationId: w.org.id,
        name: 'Second',
        slug: `second-${randomUUID().slice(0, 6)}`,
      },
    });
    a = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    b = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
    c = await mkProject(w.pm, w.org.id, ws2.id, 'Gamma');
  });

  const base = () => `${API}/organizations/${w.org.id}`;
  const mkSprint = async (
    name: string,
    startDate: string,
    endDate: string,
    workspaceId?: string,
  ) => {
    const res = await w.pm.b
      .post(`${base()}/sprints`)
      .send({ workspaceId: workspaceId ?? w.workspace.id, name, startDate, endDate });
    expect(res.status).toBe(201);
    return res.body.sprint.id as string;
  };
  const addTasks = async (sprintId: string, taskIds: string[]) =>
    expect(
      (await w.pm.b.post(`${base()}/sprints/${sprintId}/tasks`).send({ taskIds })).status,
    ).toBe(200);
  const start = async (id: string) =>
    expect((await w.pm.b.post(`${base()}/sprints/${id}/start`)).status).toBe(200);
  const complete = async (id: string, carryOverTo: string | null = null) =>
    expect(
      (await w.pm.b.post(`${base()}/sprints/${id}/complete`).send({ carryOverTo })).status,
    ).toBe(200);
  const task = async (projectId: string, status: string, estimate: number | null, title = 'Task') =>
    (await mkTask(w.pm, w.org.id, projectId, { title, status, estimate })).id;

  const get = async (query: Record<string, string> = {}, user = w.member, orgId = w.org.id) => {
    const qs = new URLSearchParams({ from: FROM, to: TO, ...query }).toString();
    return user.b.get(`${API}/organizations/${orgId}/analytics/sprints?${qs}`);
  };
  const data = async (query: Record<string, string> = {}) => {
    const res = await get(query);
    expect(res.status).toBe(200);
    return res.body as SprintAnalyticsDto;
  };
  const row = (r: SprintAnalyticsDto, name: string) => {
    const found = r.sprints.find((s) => s.name === name);
    if (!found) throw new Error(`no sprint row "${name}" in ${r.sprints.map((s) => s.name)}`);
    return found as SprintAnalyticsRow;
  };

  /**
   * A fixed history in workspace 1 (range 2026-12-01 .. 2026-12-07):
   *   Before   11-20..11-30  completed  -> outside (ends the day before the range)
   *   Edge-in  11-28..12-01  planned    -> inside (ends on the first day)
   *   Done     11-25..12-02  completed  -> tasks: A1 done 3, B1 done 5, A2 open 2 (carried), B2 cancelled 8
   *   Live     12-03..12-10  active     -> carried A2 + A3 done 4, B3 todo 1, A4 cancelled 9
   *   Edge-out 12-07..12-14  planned    -> inside (starts on the last day)
   *   After    12-08..12-14  planned    -> outside
   * and in workspace 2: Gamma 12-02..12-06 completed: C1 done 1, C2 done 2, C3 open 6 (dropped).
   */
  const history = async () => {
    await mkSprint('Before', '2026-11-20', '2026-11-30');
    await mkSprint('Edge-in', '2026-11-28', '2026-12-01');
    await mkSprint('Edge-out', '2026-12-07', '2026-12-14');
    await mkSprint('After', '2026-12-08', '2026-12-14');
    const done = await mkSprint('Done', '2026-11-25', '2026-12-02');
    const live = await mkSprint('Live', '2026-12-03', '2026-12-10');
    const a1 = await task(a.id, 'COMPLETED', 3, 'A1');
    const b1 = await task(b.id, 'COMPLETED', 5, 'B1');
    const a2 = await task(a.id, 'IN_PROGRESS', 2, 'A2');
    const b2 = await task(b.id, 'CANCELLED', 8, 'B2');
    await addTasks(done, [a1, b1, a2, b2]);
    await start(done);
    const a3 = await task(a.id, 'COMPLETED', 4, 'A3');
    const b3 = await task(b.id, 'TODO', 1, 'B3');
    const a4 = await task(a.id, 'CANCELLED', 9, 'A4');
    await addTasks(live, [a3, b3, a4]);
    await complete(done, live); // A2 moves on to "Live"
    await start(live);

    const gamma = await mkSprint('Gamma', '2026-12-02', '2026-12-06', ws2.id);
    const c1 = await task(c.id, 'COMPLETED', 1, 'C1');
    const c2 = await task(c.id, 'COMPLETED', 2, 'C2');
    const c3 = await task(c.id, 'IN_PROGRESS', 6, 'C3');
    await addTasks(gamma, [c1, c2, c3]);
    await start(gamma);
    await complete(gamma, null); // C3 is dropped
    // the old one, completed so that it really has a report
    const before = await prisma.sprint.findFirstOrThrow({ where: { name: 'Before' } });
    expect(before.status).toBe('PLANNED');
    return { done, live, gamma };
  };

  it('every number of every sprint matches the records', async () => {
    const { done, live, gamma } = await history();
    const r = await data();

    expect(r.sprints.map((s) => s.name)).toEqual(['Done', 'Edge-in', 'Gamma', 'Live', 'Edge-out']);
    expect(r.counts).toEqual({ total: 5, planned: 2, active: 1, completed: 2 });
    expect(r.truncated).toBe(false);

    // completed sprint, from its frozen report: the cancelled task is not "planned"
    const d = row(r, 'Done');
    expect(d).toMatchObject({
      id: done,
      status: 'COMPLETED',
      startDate: '2026-11-25',
      endDate: '2026-12-02',
      tasks: { planned: 3, completed: 2 },
      points: { planned: 10, completed: 8 },
      completionRate: 67,
      carriedOver: 1,
      dropped: 1, // the cancelled task is sent back to the backlog
    });
    expect(d.completedAt).not.toBeNull();
    const g = row(r, 'Gamma');
    expect(g).toMatchObject({
      id: gamma,
      tasks: { planned: 3, completed: 2 },
      points: { planned: 9, completed: 3 },
      completionRate: 67,
      carriedOver: 0,
      dropped: 1,
    });

    // active sprint: live from the tasks as they are now (A2 carried in + 3 added)
    expect(row(r, 'Live')).toMatchObject({
      id: live,
      status: 'ACTIVE',
      tasks: { planned: 3, completed: 1 }, // A2, A3, B3 (A4 cancelled)
      points: { planned: 7, completed: 4 },
      completionRate: 33,
      carriedOver: null,
      dropped: null,
      scopeChange: null,
    });
    // planned sprints have no tasks yet: no rate, never a fake 0%
    expect(row(r, 'Edge-in')).toMatchObject({
      status: 'PLANNED',
      tasks: { planned: 0, completed: 0 },
      completionRate: null,
    });
    expect(row(r, 'Edge-out').completionRate).toBeNull();

    // only completed sprints feed the summary: velocity = points completed
    expect(r.completed).toEqual({
      tasksPlanned: 6,
      tasksCompleted: 4,
      completionRate: 67,
      pointsPlanned: 19,
      pointsCompleted: 11,
      averageVelocityPoints: 5.5,
      averageVelocityTasks: 2,
      carriedOver: 1,
      dropped: 2,
    });

    // and the same numbers straight from the tables
    for (const s of [d, g]) {
      const links = await prisma.sprintTask.findMany({
        where: { sprintId: s.id },
        include: { task: true },
      });
      const live = links.filter((l) => l.task.status !== 'CANCELLED');
      expect(live.length).toBe(s.tasks.planned);
      expect(links.filter((l) => l.outcome === 'DONE').length).toBe(s.tasks.completed);
      expect(links.filter((l) => l.outcome === 'CARRIED_OVER').length).toBe(s.carriedOver);
      expect(links.filter((l) => l.outcome === 'DROPPED').length).toBe(s.dropped);
    }
    const liveLinks = await prisma.sprintTask.findMany({
      where: { sprintId: live, isOpen: true },
      include: { task: true },
    });
    const open = liveLinks.filter((l) => l.task.status !== 'CANCELLED');
    expect(open.length).toBe(3);
    expect(open.filter((l) => l.task.status === 'COMPLETED').length).toBe(1);
    expect(open.reduce((x, l) => x + (l.task.estimate ?? 0), 0)).toBe(7);
  });

  it('the sprint report keeps its numbers even when a task changes later', async () => {
    const { done } = await history();
    const before = row(await data(), 'Done');
    const a2 = await prisma.task.findFirstOrThrow({ where: { title: 'A2' } });
    await prisma.task.update({ where: { id: a2.id }, data: { status: 'COMPLETED', estimate: 50 } });
    const after = row(await data(), 'Done');
    expect(after.id).toBe(done);
    expect(after.tasks).toEqual(before.tasks);
    expect(after.points).toEqual(before.points);
    // ...but the active sprint is live, so it does change
    expect(row(await data(), 'Live').tasks.completed).toBe(2);
  });

  describe('date range', () => {
    it('includes a sprint that ends on the first day or starts on the last day, and no others', async () => {
      await history();
      const names = (await data()).sprints.map((s) => s.name);
      expect(names).toContain('Edge-in');
      expect(names).toContain('Edge-out');
      expect(names).not.toContain('Before'); // ended the day before
      expect(names).not.toContain('After'); // starts the day after
    });
    it('a narrower range keeps only the sprints that overlap it', async () => {
      await history();
      const r = await data({ from: '2026-12-03', to: '2026-12-03' });
      expect(r.sprints.map((s) => s.name)).toEqual(['Gamma', 'Live']);
      expect(r.scope).toMatchObject({ from: '2026-12-03', to: '2026-12-03' });
    });
    it('the history before the range is reachable by moving the range', async () => {
      await history();
      const r = await data({ from: '2026-11-01', to: '2026-11-22' });
      expect(r.sprints.map((s) => s.name)).toEqual(['Before']);
    });
  });

  describe('filters', () => {
    it('a workspace limits it to that workspace', async () => {
      await history();
      const one = await data({ workspaceId: w.workspace.id });
      expect(one.sprints.map((s) => s.name)).toEqual(['Done', 'Edge-in', 'Live', 'Edge-out']);
      expect(one.completed.tasksPlanned).toBe(3);
      const two = await data({ workspaceId: ws2.id });
      expect(two.sprints.map((s) => s.name)).toEqual(['Gamma']);
      expect(two.completed).toMatchObject({ pointsCompleted: 3, dropped: 1 });
    });
    it('a project counts only its own tasks, in the workspace it belongs to', async () => {
      await history();
      const r = await data({ projectId: a.id });
      // sprints without any task of project A are left out
      expect(r.sprints.map((s) => s.name)).toEqual(['Done', 'Live']);
      expect(row(r, 'Done')).toMatchObject({
        tasks: { planned: 2, completed: 1 }, // A1 done, A2 open (B1, B2 are project B)
        points: { planned: 5, completed: 3 },
        completionRate: 50,
        carriedOver: 1,
        dropped: 0,
        scopeChange: null,
      });
      expect(row(r, 'Live')).toMatchObject({
        tasks: { planned: 2, completed: 1 }, // A2, A3 (A4 cancelled)
        points: { planned: 6, completed: 4 },
      });
      const other = await data({ projectId: c.id });
      expect(other.sprints.map((s) => s.name)).toEqual(['Gamma']);
      expect(row(other, 'Gamma').tasks).toEqual({ planned: 3, completed: 2 });
    });
    it('a finished sprint with none of the project’s tasks is left out, not shown as empty', async () => {
      await history();
      const only = await mkSprint('Only B', '2026-12-02', '2026-12-04');
      await addTasks(only, [await task(b.id, 'COMPLETED', 2, 'OB')]);
      // workspace 1 already has an active sprint; finish it first so this one can run
      await prisma.sprint.updateMany({
        where: { name: 'Live' },
        data: { status: 'PLANNED', startedAt: null },
      });
      await start(only);
      await complete(only, null);
      expect(row(await data(), 'Only B').tasks).toEqual({ planned: 1, completed: 1 });
      const r = await data({ projectId: a.id });
      expect(r.sprints.map((s) => s.name)).toEqual(['Done', 'Live']);
      expect(r.counts.completed).toBe(1);
    });
    it('a project of another workspace than the one chosen is not found', async () => {
      await history();
      expect((await get({ workspaceId: ws2.id, projectId: a.id })).status).toBe(404);
    });
  });

  describe('empty data', () => {
    it('no sprints at all gives zeros and no rates (not a fake 0% or 100%)', async () => {
      const r = await data();
      expect(r.sprints).toEqual([]);
      expect(r.counts).toEqual({ total: 0, planned: 0, active: 0, completed: 0 });
      expect(r.completed).toEqual({
        tasksPlanned: 0,
        tasksCompleted: 0,
        completionRate: null,
        pointsPlanned: 0,
        pointsCompleted: 0,
        averageVelocityPoints: null,
        averageVelocityTasks: null,
        carriedOver: 0,
        dropped: 0,
      });
    });
    it('an active sprint with no tasks has a null rate; tasks without estimates give 0 points', async () => {
      const id = await mkSprint('Empty', '2026-12-02', '2026-12-05');
      await start(id);
      expect(row(await data(), 'Empty')).toMatchObject({
        tasks: { planned: 0, completed: 0 },
        points: { planned: 0, completed: 0 },
        completionRate: null,
      });
      const t = await task(a.id, 'COMPLETED', null);
      await addTasks(id, [t]);
      expect(row(await data(), 'Empty')).toMatchObject({
        tasks: { planned: 1, completed: 1 },
        points: { planned: 0, completed: 0 },
        completionRate: 100,
      });
    });
    it('a completed sprint without finished work still counts as a sprint with 0 velocity', async () => {
      const id = await mkSprint('Flop', '2026-12-02', '2026-12-05');
      const t = await task(a.id, 'TODO', 5);
      await addTasks(id, [t]);
      await start(id);
      await complete(id, null);
      const r = await data();
      expect(row(r, 'Flop')).toMatchObject({
        tasks: { planned: 1, completed: 0 },
        completionRate: 0,
        dropped: 1,
      });
      expect(r.completed).toMatchObject({
        completionRate: 0,
        pointsCompleted: 0,
        averageVelocityPoints: 0,
      });
    });
  });

  describe('validation', () => {
    it.each([
      ['from after to', { from: '2026-12-09', to: '2026-12-01' }],
      ['a range over 366 days', { from: '2025-01-01', to: '2026-12-01' }],
      ['a bad date', { from: 'yesterday' }],
      ['an unknown filter', { sprintId: randomUUID() }],
      ['a bad workspace id', { workspaceId: 'nope' }],
    ])('rejects %s', async (_name, query) => {
      expect((await get(query as Record<string, string>)).status).toBe(400);
    });
    it('defaults to the last 30 days ending today when no dates are given', async () => {
      const day = (offset: number) =>
        new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      await mkSprint('Now', day(-2), day(5));
      await mkSprint('Long ago', day(-60), day(-40));
      const res = await w.member.b.get(`${base()}/analytics/sprints`);
      expect(res.status).toBe(200);
      const r = res.body as SprintAnalyticsDto;
      expect(r.scope.to).toBe(day(0));
      expect(r.sprints.map((s) => s.name)).toEqual(['Now']);
    });
  });

  describe('tenant isolation and permissions', () => {
    it('never counts another organization’s sprints, and treats its ids as not found', async () => {
      const theirs = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Theirs');
      await prisma.sprint.create({
        data: {
          organizationId: w.otherOrg.id,
          workspaceId: w.otherWorkspace.id,
          name: 'Foreign',
          nameKey: 'foreign',
          startDate: new Date('2026-12-02T00:00:00.000Z'),
          endDate: new Date('2026-12-05T00:00:00.000Z'),
          status: 'ACTIVE',
          startedAt: new Date('2026-12-02T08:00:00.000Z'),
          createdById: w.outsider.id,
        },
      });
      await mkSprint('Mine', '2026-12-02', '2026-12-05');
      expect((await data()).sprints.map((s) => s.name)).toEqual(['Mine']);
      expect((await get({ projectId: theirs.id })).status).toBe(404);
      expect((await get({ workspaceId: w.otherWorkspace.id })).status).toBe(404);
      const other = await get({}, w.outsider, w.otherOrg.id);
      expect(other.status).toBe(200);
      expect((other.body as SprintAnalyticsDto).sprints.map((s) => s.name)).toEqual(['Foreign']);
    });
    it('is closed to people outside the organization, and to anonymous visitors', async () => {
      expect([403, 404]).toContain((await get({}, w.outsider)).status);
      const anon = await request(app.getHttpServer()).get(`${base()}/analytics/sprints`);
      expect(anon.status).toBe(401);
    });
    it('every member, even a viewer, may read it', async () => {
      for (const user of [w.viewer, w.member, w.admin, w.owner]) {
        expect((await get({}, user)).status).toBe(200);
      }
    });
  });
});
