import type { INestApplication } from '@nestjs/common';
import type { TaskAnalyticsDto, TaskPriority, TaskStatus } from '@worksync/shared';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, resetProjectData, World } from './project-helpers';

const FROM = '2026-12-01';
const TO = '2026-12-07';
const at = (iso: string) => new Date(iso);
const DAY = 86_400_000;
const dateOnly = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

/** Task analytics (Phase 12, slice 1): every number is compared with the records themselves. */
describe('Task analytics API (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let a: { id: string }; // project A, workspace 1
  let b: { id: string }; // project B, workspace 1
  let c: { id: string }; // project C, workspace 2
  let archived: { id: string }; // archived project, workspace 1
  let ws2: { id: string };
  let n = 0;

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
    archived = await mkProject(w.pm, w.org.id, w.workspace.id, 'Old');
  });

  const seed = async (
    projectId: string,
    over: {
      status?: TaskStatus;
      priority?: TaskPriority;
      createdAt?: string;
      completedAt?: string | null;
      dueDate?: string | null;
      assignees?: string[];
      org?: string;
      by?: string;
    } = {},
  ) => {
    n += 1;
    const status = over.status ?? 'TODO';
    return prisma.task.create({
      data: {
        organizationId: over.org ?? w.org.id,
        projectId,
        number: n,
        title: `Task ${n}`,
        status,
        priority: over.priority ?? 'MEDIUM',
        dueDate: over.dueDate ? at(`${over.dueDate}T00:00:00.000Z`) : null,
        completedAt:
          over.completedAt === undefined
            ? status === 'COMPLETED'
              ? at('2026-12-03T12:00:00.000Z')
              : null
            : over.completedAt
              ? at(over.completedAt)
              : null,
        position: n,
        createdById: over.by ?? w.pm.id,
        createdAt: at(over.createdAt ?? '2026-12-02T09:00:00.000Z'),
        assignees: over.assignees
          ? { create: over.assignees.map((userId) => ({ userId })) }
          : undefined,
      },
    });
  };
  const get = async (query: Record<string, string> = {}, user = w.member, orgId = w.org.id) => {
    const qs = new URLSearchParams({ from: FROM, to: TO, ...query }).toString();
    return user.b.get(`${API}/organizations/${orgId}/analytics/tasks?${qs}`);
  };
  const data = async (query: Record<string, string> = {}) => {
    const res = await get(query);
    expect(res.status).toBe(200);
    return res.body as TaskAnalyticsDto;
  };

  it('summary, status and priority counts match the records exactly', async () => {
    await seed(a.id, { status: 'TODO', priority: 'LOW' });
    await seed(a.id, { status: 'TODO', priority: 'HIGH' });
    await seed(a.id, { status: 'IN_PROGRESS', priority: 'HIGH' });
    await seed(b.id, { status: 'COMPLETED', priority: 'CRITICAL' });
    await seed(b.id, { status: 'COMPLETED', priority: 'MEDIUM' });
    await seed(b.id, { status: 'CANCELLED', priority: 'LOW' });
    await seed(b.id, { status: 'BACKLOG', priority: 'MEDIUM', dueDate: dateOnly(-3) }); // overdue
    await seed(b.id, { status: 'IN_REVIEW', priority: 'MEDIUM', dueDate: dateOnly(5) }); // not yet
    await seed(b.id, { status: 'COMPLETED', dueDate: dateOnly(-3) }); // done: never overdue
    await seed(b.id, { status: 'CANCELLED', dueDate: dateOnly(-3) }); // cancelled: never overdue

    const r = await data();
    expect(r.summary).toEqual({
      total: 10,
      open: 5,
      completed: 3,
      cancelled: 2,
      overdue: 1,
      completionRate: 38, // 3 of the 8 that are not cancelled
    });
    expect(r.byStatus).toEqual({
      BACKLOG: 1,
      TODO: 2,
      IN_PROGRESS: 1,
      IN_REVIEW: 1,
      COMPLETED: 3,
      CANCELLED: 2,
    });
    expect(r.byPriority).toEqual({ LOW: 2, MEDIUM: 5, HIGH: 2, CRITICAL: 1 });

    // and the same numbers straight from the table
    expect(await prisma.task.count({ where: { organizationId: w.org.id } })).toBe(r.summary.total);
    for (const [status, count] of Object.entries(r.byStatus)) {
      expect(await prisma.task.count({ where: { status: status as TaskStatus } })).toBe(count);
    }
  });

  it('an empty organization gives zeros and no completion rate (not a fake 0% or 100%)', async () => {
    const r = await data();
    expect(r.summary).toEqual({
      total: 0,
      open: 0,
      completed: 0,
      cancelled: 0,
      overdue: 0,
      completionRate: null,
    });
    expect(r.workload).toEqual({ people: [], unassigned: 0, truncated: false });
    expect(r.cycle).toEqual({ completedInRange: 0, averageDays: null });
    expect(r.series).toHaveLength(7);
    expect(r.series.every((p) => p.created === 0 && p.completed === 0)).toBe(true);
  });

  describe('the daily series', () => {
    it('counts by UTC day, includes empty days, and respects both edges of the range', async () => {
      await seed(a.id, { createdAt: '2026-11-30T23:59:59.999Z' }); // just before
      await seed(a.id, { createdAt: '2026-12-01T00:00:00.000Z' }); // first instant
      await seed(a.id, { createdAt: '2026-12-01T18:00:00.000Z' });
      await seed(a.id, { createdAt: '2026-12-04T10:00:00.000Z' });
      await seed(a.id, { createdAt: '2026-12-07T23:59:59.999Z' }); // last instant
      await seed(a.id, { createdAt: '2026-12-08T00:00:00.000Z' }); // just after
      await seed(a.id, {
        status: 'COMPLETED',
        createdAt: '2026-11-01T00:00:00.000Z',
        completedAt: '2026-12-04T08:00:00.000Z',
      });
      await seed(a.id, {
        status: 'COMPLETED',
        createdAt: '2026-11-01T00:00:00.000Z',
        completedAt: '2026-12-08T00:00:00.000Z', // after the range
      });

      const r = await data();
      expect(r.series.map((p) => p.date)).toEqual([
        '2026-12-01',
        '2026-12-02',
        '2026-12-03',
        '2026-12-04',
        '2026-12-05',
        '2026-12-06',
        '2026-12-07',
      ]);
      expect(r.series.map((p) => p.created)).toEqual([2, 0, 0, 1, 0, 0, 1]);
      expect(r.series.map((p) => p.completed)).toEqual([0, 0, 0, 1, 0, 0, 0]);

      const createdInRange = await prisma.task.count({
        where: { createdAt: { gte: at('2026-12-01T00:00:00Z'), lt: at('2026-12-08T00:00:00Z') } },
      });
      expect(r.series.reduce((s, p) => s + p.created, 0)).toBe(createdInRange);
    });

    it('a task reopened after completing is not counted as completed', async () => {
      await seed(a.id, { status: 'IN_PROGRESS', completedAt: null });
      await seed(a.id, { status: 'COMPLETED', completedAt: '2026-12-02T08:00:00.000Z' });
      expect((await data()).series.reduce((s, p) => s + p.completed, 0)).toBe(1);
    });
  });

  it('average days to complete uses only tasks completed inside the range', async () => {
    await seed(a.id, {
      status: 'COMPLETED',
      createdAt: '2026-12-01T00:00:00.000Z',
      completedAt: '2026-12-03T00:00:00.000Z',
    }); // 2 days
    await seed(a.id, {
      status: 'COMPLETED',
      createdAt: '2026-11-30T00:00:00.000Z',
      completedAt: '2026-12-04T00:00:00.000Z',
    }); // 4 days
    await seed(a.id, {
      status: 'COMPLETED',
      createdAt: '2026-10-01T00:00:00.000Z',
      completedAt: '2026-11-15T00:00:00.000Z',
    }); // outside
    await seed(a.id, {
      status: 'COMPLETED',
      createdAt: '2026-12-01T00:00:00.000Z',
      completedAt: '2026-12-08T00:00:00.000Z',
    }); // the very next instant: outside
    await seed(a.id, { status: 'IN_PROGRESS' });
    const r = await data();
    expect(r.cycle).toEqual({ completedInRange: 2, averageDays: 3 });
  });

  describe('workload', () => {
    it('counts open tasks per person, shared tasks for each person, and ignores finished work', async () => {
      await seed(a.id, { assignees: [w.dev.id] });
      await seed(a.id, { assignees: [w.dev.id, w.member.id], dueDate: dateOnly(-2) });
      await seed(a.id, { assignees: [w.dev.id], status: 'COMPLETED' });
      await seed(a.id, { assignees: [w.member.id], status: 'CANCELLED' });
      await seed(a.id, {}); // unassigned and open
      await seed(a.id, { status: 'COMPLETED' }); // unassigned but finished

      const r = await data();
      expect(r.workload.people).toEqual([
        { userId: w.dev.id, name: w.dev.name, open: 2, overdue: 1 },
        { userId: w.member.id, name: w.member.name, open: 1, overdue: 1 },
      ]);
      expect(r.workload.unassigned).toBe(1);
      expect(r.workload.truncated).toBe(false);
      // the same, straight from the table
      expect(
        await prisma.taskAssignee.count({
          where: { userId: w.dev.id, task: { status: { notIn: ['COMPLETED', 'CANCELLED'] } } },
        }),
      ).toBe(2);
    });
  });

  describe('filters', () => {
    beforeEach(async () => {
      await seed(a.id, { status: 'TODO' });
      await seed(a.id, { status: 'COMPLETED' });
      await seed(b.id, { status: 'TODO' });
      await seed(c.id, { status: 'TODO' });
      await seed(c.id, { status: 'TODO' });
      await seed(archived.id, { status: 'TODO' });
      await prisma.project.update({ where: { id: archived.id }, data: { archivedAt: new Date() } });
    });

    it('no filter: the whole organization, without archived projects', async () => {
      expect((await data()).summary.total).toBe(5);
    });
    it('the activity numbers follow the workspace and project filters too', async () => {
      await seed(a.id, { createdAt: '2026-12-02T09:00:00.000Z' }); // already seeded 1 in a: +1
      await seed(c.id, {
        status: 'COMPLETED',
        createdAt: '2026-12-02T09:00:00.000Z',
        completedAt: '2026-12-04T09:00:00.000Z',
      });
      const created = (r: TaskAnalyticsDto) => r.series.reduce((s, p) => s + p.created, 0);
      const done = (r: TaskAnalyticsDto) => r.series.reduce((s, p) => s + p.completed, 0);
      const all = await data();
      const one = await data({ workspaceId: w.workspace.id });
      const two = await data({ workspaceId: ws2.id });
      const proj = await data({ projectId: c.id });
      expect([created(all), created(one), created(two), created(proj)]).toEqual([7, 4, 3, 3]);
      expect([done(all), done(one), done(two), done(proj)]).toEqual([2, 1, 1, 1]);
      expect([
        all.cycle.completedInRange,
        one.cycle.completedInRange,
        two.cycle.completedInRange,
      ]).toEqual([2, 1, 1]);
    });
    it('a workspace limits it to that workspace', async () => {
      expect((await data({ workspaceId: w.workspace.id })).summary.total).toBe(3);
      expect((await data({ workspaceId: ws2.id })).summary.total).toBe(2);
    });
    it('a project limits it to that project', async () => {
      const r = await data({ projectId: a.id });
      expect(r.summary.total).toBe(2);
      expect(r.scope).toMatchObject({ projectId: a.id, workspaceId: null, from: FROM, to: TO });
    });
    it('an archived project is counted only when picked on purpose', async () => {
      expect((await data({ projectId: archived.id })).summary.total).toBe(1);
    });
    it('a project of another workspace than the one chosen is not found', async () => {
      expect((await get({ workspaceId: ws2.id, projectId: a.id })).status).toBe(404);
      expect((await data({ workspaceId: w.workspace.id, projectId: a.id })).summary.total).toBe(2);
    });
    it('the date range does not change the snapshot numbers, only the activity', async () => {
      const wide = await data({ from: '2026-01-01', to: '2026-12-31' });
      const narrow = await data({ from: '2026-12-10', to: '2026-12-10' });
      expect(narrow.summary).toEqual(wide.summary);
      expect(narrow.series).toHaveLength(1);
      expect(narrow.series[0]).toEqual({ date: '2026-12-10', created: 0, completed: 0 });
    });
  });

  describe('validation', () => {
    it.each([
      ['a bad date', { from: '12/01/2026' }],
      ['a backwards range', { from: '2026-12-07', to: '2026-12-01' }],
      ['more than a year', { from: '2025-01-01', to: '2026-12-07' }],
      ['a bad id', { projectId: 'nope' }],
      ['an unknown filter', { owner: 'me' }],
    ])('rejects %s', async (_name, query) => {
      expect((await get(query as Record<string, string>)).status).toBe(400);
    });
    it('defaults to the last 30 days ending today when no dates are given', async () => {
      await seed(a.id, { createdAt: new Date().toISOString() });
      const res = await w.member.b.get(`${API}/organizations/${w.org.id}/analytics/tasks`);
      expect(res.status).toBe(200);
      const r = res.body as TaskAnalyticsDto;
      expect(r.series).toHaveLength(30);
      expect(r.scope.to).toBe(dateOnly(0));
      expect(r.series.at(-1)!.created).toBe(1);
    });
  });

  describe('tenant isolation and permissions', () => {
    it('never counts another organization’s tasks, and treats its ids as not found', async () => {
      const theirs = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Theirs');
      await seed(theirs.id, { org: w.otherOrg.id, by: w.outsider.id, assignees: undefined });
      await seed(a.id, { status: 'TODO' });
      expect((await data()).summary.total).toBe(1);
      expect((await get({ projectId: theirs.id })).status).toBe(404);
      expect((await get({ workspaceId: w.otherWorkspace.id })).status).toBe(404);
      const other = await get({}, w.outsider, w.otherOrg.id);
      expect(other.status).toBe(200);
      expect((other.body as TaskAnalyticsDto).summary.total).toBe(1); // only their own
    });
    it('is closed to people outside the organization, and to anonymous visitors', async () => {
      expect([403, 404]).toContain((await get({}, w.outsider)).status);
      const anon = await request(app.getHttpServer()).get(
        `${API}/organizations/${w.org.id}/analytics/tasks`,
      );
      expect(anon.status).toBe(401);
    });
    it('every member, even a viewer, may read it', async () => {
      await seed(a.id, {});
      for (const user of [w.viewer, w.member, w.admin, w.owner]) {
        expect((await get({}, user)).status).toBe(200);
      }
    });
  });
});
