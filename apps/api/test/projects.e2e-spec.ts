import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { newUser } from './org-helpers';
import {
  API,
  buildWorld,
  isoDay,
  mkLabel,
  mkProject,
  mkTask,
  resetProjectData,
  World,
} from './project-helpers';

describe('Projects (e2e)', () => {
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
  });

  const base = () => `${API}/organizations/${w.org.id}/projects`;

  // ================================================================ creating
  describe('creating projects', () => {
    it('lets Project Managers and above create projects, and nobody below', async () => {
      for (const u of [w.owner, w.admin, w.pm]) {
        const res = await u.b
          .post(base())
          .send({ workspaceId: w.workspace.id, name: `By ${u.name}` });
        expect(res.status).toBe(201);
      }
      for (const u of [w.dev, w.member, w.viewer]) {
        const res = await u.b.post(base()).send({ workspaceId: w.workspace.id, name: 'Nope' });
        expect(res.status).toBe(403);
      }
    });

    it('derives a short key from the name and makes the creator a member', async () => {
      const res = await w.pm.b
        .post(base())
        .send({ workspaceId: w.workspace.id, name: 'Platform Team' });
      expect(res.body.project).toMatchObject({
        key: 'PT',
        name: 'Platform Team',
        status: 'PLANNING',
        memberCount: 1,
      });
      const single = await w.pm.b
        .post(base())
        .send({ workspaceId: w.workspace.id, name: 'Billing' });
      expect(single.body.project.key).toBe('BIL');
    });

    it('keeps derived keys unique inside a workspace', async () => {
      const a = await mkProject(w.pm, w.org.id, w.workspace.id, 'Platform Team');
      const b = await mkProject(w.pm, w.org.id, w.workspace.id, 'Payment Tools');
      expect(a.key).toBe('PT');
      expect(b.key).toBe('PT2');
    });

    it('rejects a duplicate or malformed explicit key', async () => {
      await mkProject(w.pm, w.org.id, w.workspace.id, 'One', { key: 'ONE' });
      const dup = await w.pm.b
        .post(base())
        .send({ workspaceId: w.workspace.id, name: 'Two', key: 'one' });
      expect(dup.status).toBe(409);
      for (const key of ['1AB', 'A', 'TOOLONGKEY12', 'A-B']) {
        const bad = await w.pm.b
          .post(base())
          .send({ workspaceId: w.workspace.id, name: 'Three', key });
        expect(bad.status).toBe(400);
      }
    });

    it('refuses a workspace that belongs to another organization', async () => {
      const res = await w.pm.b
        .post(base())
        .send({ workspaceId: w.otherWorkspace.id, name: 'Sneaky' });
      expect(res.status).toBe(400);
      expect(await prisma.project.count()).toBe(0);
    });

    it('validates names and dates', async () => {
      expect(
        (await w.pm.b.post(base()).send({ workspaceId: w.workspace.id, name: 'A' })).status,
      ).toBe(400);
      const dates = await w.pm.b.post(base()).send({
        workspaceId: w.workspace.id,
        name: 'Dated',
        startDate: isoDay(10),
        dueDate: isoDay(5),
      });
      expect(dates.status).toBe(400);
      expect(dates.body.details[0].field).toBe('dueDate');
      const bad = await w.pm.b
        .post(base())
        .send({ workspaceId: w.workspace.id, name: 'Dated', startDate: '31/12/2026' });
      expect(bad.status).toBe(400);
    });

    it('records the creation in the project activity feed', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      const feed = await w.viewer.b.get(`${base()}/${p.id}/activity`);
      expect(feed.body.items[0]).toMatchObject({
        type: 'project.created',
        actor: { name: 'Priya' },
      });
    });
  });

  // ================================================================= reading
  describe('listing and reading', () => {
    it('lets every member read projects, including Viewers', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      for (const u of [w.owner, w.admin, w.pm, w.dev, w.member, w.viewer]) {
        expect((await u.b.get(base())).body.projects).toHaveLength(1);
        expect((await u.b.get(`${base()}/${p.id}`)).status).toBe(200);
      }
    });

    it('filters by status, search text and archived state', async () => {
      const a = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha Rollout', {
        status: 'ACTIVE',
      });
      await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta Tools');
      await w.pm.b.post(`${base()}/${a.id}/archive`);

      const names = async (qs: string) =>
        (await w.dev.b.get(`${base()}${qs}`)).body.projects.map((p: { name: string }) => p.name);
      expect(await names('')).toEqual(['Beta Tools']); // archived hidden by default
      expect(await names('?includeArchived=true')).toEqual(['Beta Tools', 'Alpha Rollout']);
      expect(await names('?q=alpha&includeArchived=true')).toEqual(['Alpha Rollout']);
      expect(await names('?status=PLANNING')).toEqual(['Beta Tools']);
      expect((await w.dev.b.get(`${base()}?status=BOGUS`)).status).toBe(400);
    });

    it('computes statistics from the real tasks', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      await mkTask(w.member, w.org.id, p.id, { status: 'COMPLETED' });
      await mkTask(w.member, w.org.id, p.id, { status: 'COMPLETED', priority: 'HIGH' });
      await mkTask(w.member, w.org.id, p.id, {
        status: 'IN_PROGRESS',
        priority: 'CRITICAL',
        dueDate: isoDay(-2),
      });
      await mkTask(w.member, w.org.id, p.id, { status: 'TODO' });
      await mkTask(w.member, w.org.id, p.id, { status: 'CANCELLED' });
      const { stats } = (await w.viewer.b.get(`${base()}/${p.id}`)).body.project;
      expect(stats).toMatchObject({ total: 5, open: 2, completed: 2, overdue: 1, progress: 50 });
      expect(stats.byStatus).toMatchObject({
        COMPLETED: 2,
        IN_PROGRESS: 1,
        TODO: 1,
        CANCELLED: 1,
        BACKLOG: 0,
      });
      expect(stats.byPriority).toMatchObject({ CRITICAL: 1, HIGH: 1, MEDIUM: 3, LOW: 0 });
    });

    it('reports null progress (not 0% or 100%) for a project with nothing to measure', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      expect((await w.viewer.b.get(`${base()}/${p.id}`)).body.project.stats.progress).toBeNull();
      await mkTask(w.member, w.org.id, p.id, { status: 'CANCELLED' });
      expect((await w.viewer.b.get(`${base()}/${p.id}`)).body.project.stats.progress).toBeNull();
    });

    it('does not count overdue work that is already completed', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      await mkTask(w.member, w.org.id, p.id, { status: 'COMPLETED', dueDate: isoDay(-5) });
      expect((await w.viewer.b.get(`${base()}/${p.id}`)).body.project.stats.overdue).toBe(0);
    });

    it('serves organization-wide numbers for the dashboard', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      const t = await mkTask(w.member, w.org.id, p.id, { dueDate: isoDay(-1) });
      await mkTask(w.member, w.org.id, p.id, { status: 'COMPLETED' });
      await w.member.b
        .put(`${API}/organizations/${w.org.id}/tasks/${t.id}/assignees`)
        .send({ userIds: [w.member.id] });
      const stats = (await w.member.b.get(`${API}/organizations/${w.org.id}/stats`)).body.stats;
      expect(stats).toEqual({ projects: 1, openTasks: 1, overdueTasks: 1, myOpenTasks: 1 });
      const dev = (await w.dev.b.get(`${API}/organizations/${w.org.id}/stats`)).body.stats;
      expect(dev.myOpenTasks).toBe(0);
    });
  });

  // ================================================================== editing
  describe('editing, archiving and deleting', () => {
    it('lets Project Managers edit; Developers cannot', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      const ok = await w.pm.b
        .patch(`${base()}/${p.id}`)
        .send({ name: 'Renamed', status: 'ACTIVE', description: 'Hi' });
      expect(ok.body.project).toMatchObject({
        name: 'Renamed',
        status: 'ACTIVE',
        description: 'Hi',
        key: p.key,
      });
      expect((await w.dev.b.patch(`${base()}/${p.id}`).send({ name: 'Nope' })).status).toBe(403);
    });

    it('refuses to change protected fields', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      for (const body of [
        { key: 'NEW' },
        { workspaceId: w.workspace.id },
        { organizationId: w.otherOrg.id },
        { taskCounter: 99 },
      ]) {
        expect((await w.pm.b.patch(`${base()}/${p.id}`).send(body)).status).toBe(400);
      }
    });

    it('checks the date rule against the values already stored', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Dated', {
        startDate: isoDay(5),
        dueDate: isoDay(20),
      });
      const res = await w.pm.b.patch(`${base()}/${p.id}`).send({ dueDate: isoDay(1) });
      expect(res.status).toBe(400);
      expect((await w.pm.b.patch(`${base()}/${p.id}`).send({ dueDate: null })).status).toBe(200);
    });

    it('archives and unarchives, and archived projects are read-only', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      expect((await w.dev.b.post(`${base()}/${p.id}/archive`)).status).toBe(403);
      const archived = await w.pm.b.post(`${base()}/${p.id}/archive`);
      expect(archived.body.project.archivedAt).not.toBeNull();
      expect((await w.pm.b.post(`${base()}/${p.id}/archive`)).status).toBe(409);
      expect((await w.pm.b.patch(`${base()}/${p.id}`).send({ name: 'Edit' })).status).toBe(409);
      expect((await w.owner.b.get(`${base()}/${p.id}`)).status).toBe(200); // still readable
      const back = await w.pm.b.post(`${base()}/${p.id}/unarchive`);
      expect(back.body.project.archivedAt).toBeNull();
      expect((await w.pm.b.patch(`${base()}/${p.id}`).send({ name: 'Edit' })).status).toBe(200);
    });

    it('deletes only archived projects, with the exact name, and removes everything inside', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id, 'Doomed');
      const t = await mkTask(w.member, w.org.id, p.id);
      await mkLabel(w.pm, w.org.id, p.id);
      await w.member.b
        .post(`${API}/organizations/${w.org.id}/tasks/${t.id}/comments`)
        .send({ body: 'hi' });

      expect(
        (await w.dev.b.delete(`${base()}/${p.id}`).send({ confirmName: 'Doomed' })).status,
      ).toBe(403);
      expect(
        (await w.pm.b.delete(`${base()}/${p.id}`).send({ confirmName: 'Doomed' })).status,
      ).toBe(409); // not archived
      await w.pm.b.post(`${base()}/${p.id}/archive`);
      const wrong = await w.pm.b.delete(`${base()}/${p.id}`).send({ confirmName: 'doomed' });
      expect(wrong.status).toBe(400);
      expect(await prisma.project.count()).toBe(1);

      expect(
        (await w.pm.b.delete(`${base()}/${p.id}`).send({ confirmName: 'Doomed' })).status,
      ).toBe(204);
      expect(await prisma.project.count()).toBe(0);
      expect(await prisma.task.count()).toBe(0);
      expect(await prisma.label.count()).toBe(0);
      expect(await prisma.taskComment.count()).toBe(0);
      expect(await prisma.activity.count()).toBe(0);
      const audit = await prisma.auditLog.findFirst({ where: { action: 'project.deleted' } });
      expect(audit?.metadata).toMatchObject({ name: 'Doomed', tasksDeleted: 1 });
    });
  });

  // ================================================================== members
  describe('project members', () => {
    it('adds organization members, refuses outsiders and duplicates, and removes them', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      const url = `${base()}/${p.id}/members`;
      const added = await w.pm.b.post(url).send({ userId: w.dev.id });
      expect(added.body.members.map((m: { user: { name: string } }) => m.user.name)).toEqual([
        'Priya',
        'Dev',
      ]);
      expect((await w.pm.b.post(url).send({ userId: w.dev.id })).status).toBe(409);
      expect((await w.pm.b.post(url).send({ userId: w.outsider.id })).status).toBe(400);
      expect((await w.dev.b.post(url).send({ userId: w.member.id })).status).toBe(403);
      expect((await w.pm.b.delete(`${url}/${w.dev.id}`)).status).toBe(204);
      expect((await w.pm.b.delete(`${url}/${w.dev.id}`)).status).toBe(404);
      expect((await w.viewer.b.get(url)).body.members).toHaveLength(1);
    });
  });

  // =================================================================== labels
  describe('labels', () => {
    it('lets Project Managers manage labels and everyone read them', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      const url = `${base()}/${p.id}/labels`;
      expect((await w.dev.b.post(url).send({ name: 'bug', color: '#ef4444' })).status).toBe(403);
      const created = await w.pm.b.post(url).send({ name: 'bug', color: '#EF4444' });
      expect(created.body.label).toMatchObject({ name: 'bug', color: '#ef4444' });
      expect((await w.viewer.b.get(url)).body.labels).toHaveLength(1);
      const renamed = await w.pm.b
        .patch(`${url}/${created.body.label.id}`)
        .send({ name: 'defect' });
      expect(renamed.body.label.name).toBe('defect');
      expect((await w.pm.b.delete(`${url}/${created.body.label.id}`)).status).toBe(204);
      expect((await w.viewer.b.get(url)).body.labels).toHaveLength(0);
    });

    it('rejects duplicate names and bad colours', async () => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      const url = `${base()}/${p.id}/labels`;
      await mkLabel(w.pm, w.org.id, p.id, 'bug');
      expect((await w.pm.b.post(url).send({ name: 'bug', color: '#000000' })).status).toBe(409);
      expect((await w.pm.b.post(url).send({ name: 'x', color: 'red' })).status).toBe(400);
    });

    it('does not let another project’s label id be edited through this project', async () => {
      const a = await mkProject(w.pm, w.org.id, w.workspace.id, 'Project A');
      const b = await mkProject(w.pm, w.org.id, w.workspace.id, 'Project B');
      const labelB = await mkLabel(w.pm, w.org.id, b.id, 'only-b');
      const res = await w.pm.b
        .patch(`${base()}/${a.id}/labels/${labelB.id}`)
        .send({ name: 'hijack' });
      expect(res.status).toBe(404);
      expect((await prisma.label.findUniqueOrThrow({ where: { id: labelB.id } })).name).toBe(
        'only-b',
      );
    });
  });

  // =========================================================== tenant isolation
  describe('tenant isolation: an outsider reaches NOTHING', () => {
    const zero = '00000000-0000-4000-8000-000000000000';
    it.each([
      ['GET', '', undefined],
      ['PATCH', '/PID', { name: 'Hacked' }],
      ['GET', '/PID', undefined],
      ['POST', '/PID/archive', undefined],
      ['POST', '/PID/unarchive', undefined],
      ['DELETE', '/PID', { confirmName: 'Platform Team' }],
      ['GET', '/PID/members', undefined],
      ['POST', '/PID/members', { userId: zero }],
      ['DELETE', `/PID/members/${zero}`, undefined],
      ['GET', '/PID/labels', undefined],
      ['POST', '/PID/labels', { name: 'x', color: '#000000' }],
      ['GET', '/PID/activity', undefined],
      ['GET', '/PID/tasks', undefined],
      ['POST', '/PID/tasks', { title: 'x' }],
    ] as const)('%s /organizations/:orgId/projects%s -> 404', async (method, suffix, body) => {
      const p = await mkProject(w.pm, w.org.id, w.workspace.id);
      const url = `${base()}${suffix.replace('PID', p.id)}`;
      const req = w.outsider.b[method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete'](url);
      const res = await (body ? req.send(body) : req);
      expect(res.status).toBe(404);
    });

    it('does not reveal another organization’s project through your own organization’s URL', async () => {
      const other = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Secret Project',
      );
      for (const u of [w.owner, w.admin, w.pm]) {
        expect((await u.b.get(`${base()}/${other.id}`)).status).toBe(404);
        expect((await u.b.patch(`${base()}/${other.id}`).send({ name: 'Stolen' })).status).toBe(
          404,
        );
        expect((await u.b.post(`${base()}/${other.id}/archive`)).status).toBe(404);
        expect((await u.b.get(`${base()}/${other.id}/tasks`)).status).toBe(404);
      }
      expect((await prisma.project.findUniqueOrThrow({ where: { id: other.id } })).name).toBe(
        'Secret Project',
      );
      // and the lists never include it
      const names = (await w.owner.b.get(`${base()}?includeArchived=true`)).body.projects.map(
        (p: { name: string }) => p.name,
      );
      expect(names).not.toContain('Secret Project');
    });

    it('does not let a member of two organizations mix their data', async () => {
      const traveller = await newUser(app, 'tess');
      await prisma.organizationMember.createMany({
        data: [
          { organizationId: w.org.id, userId: traveller.id, role: 'MEMBER' },
          { organizationId: w.otherOrg.id, userId: traveller.id, role: 'MEMBER' },
        ],
      });
      const mine = await mkProject(w.pm, w.org.id, w.workspace.id, 'Acme Only');
      const theirs = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Globex Only');
      const inAcme = (await traveller.b.get(base())).body.projects.map(
        (p: { name: string }) => p.name,
      );
      expect(inAcme).toEqual(['Acme Only']);
      expect((await traveller.b.get(`${base()}/${theirs.id}`)).status).toBe(404);
      const inGlobex = await traveller.b.get(
        `${API}/organizations/${w.otherOrg.id}/projects/${mine.id}`,
      );
      expect(inGlobex.status).toBe(404);
    });
  });
});
