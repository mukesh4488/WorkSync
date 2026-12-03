import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import {
  API,
  buildWorld,
  columnOrder,
  isoDay,
  mkLabel,
  mkProject,
  mkTask,
  resetProjectData,
  World,
} from './project-helpers';

describe('Tasks (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let project: { id: string; key: string };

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
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Platform Team');
  });

  const org = () => `${API}/organizations/${w.org.id}`;
  const inProject = () => `${org()}/projects/${project.id}/tasks`;
  const one = (id: string) => `${org()}/tasks/${id}`;
  const task = (body: Record<string, unknown> = {}) => mkTask(w.member, w.org.id, project.id, body);
  const move = (id: string, body: Record<string, unknown>) =>
    w.member.b.post(`${one(id)}/move`).send(body);

  // ============================================================== creating
  describe('creating', () => {
    it('lets everyone but Viewers create tasks, with sensible defaults', async () => {
      for (const u of [w.owner, w.admin, w.pm, w.dev, w.member]) {
        expect((await u.b.post(inProject()).send({ title: `by ${u.name}` })).status).toBe(201);
      }
      expect((await w.viewer.b.post(inProject()).send({ title: 'nope' })).status).toBe(403);

      const t = (await w.member.b.post(inProject()).send({ title: 'Defaults' })).body.task;
      expect(t).toMatchObject({
        status: 'TODO',
        priority: 'MEDIUM',
        key: 'PT-6',
        createdBy: { name: 'Mia' },
      });
      expect(t.completedAt).toBeNull();
    });

    it('numbers tasks sequentially, and never repeats a number even when created simultaneously', async () => {
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) => w.member.b.post(inProject()).send({ title: `T${i}` })),
      );
      expect(results.every((r) => r.status === 201)).toBe(true);
      const numbers = results.map((r) => r.body.task.number).sort((a, b) => a - b);
      expect(numbers).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    });

    it('validates input', async () => {
      for (const body of [
        {},
        { title: '' },
        { title: 'x', status: 'DONE' },
        { title: 'x', priority: 'URGENT' },
        { title: 'x', dueDate: '12/31/2026' },
      ]) {
        expect((await w.member.b.post(inProject()).send(body)).status).toBe(400);
      }
    });

    it('sets completedAt when a task is created already completed', async () => {
      const t = await task({ status: 'COMPLETED' });
      const detail = (await w.member.b.get(one(t.id))).body.task;
      expect(detail.completedAt).not.toBeNull();
    });

    it('accepts only organization members as assignees and only this project’s labels', async () => {
      const other = await mkProject(w.pm, w.org.id, w.workspace.id, 'Other Project');
      const foreignLabel = await mkLabel(w.pm, w.org.id, other.id, 'elsewhere');
      const myLabel = await mkLabel(w.pm, w.org.id, project.id, 'mine');
      expect(
        (await w.member.b.post(inProject()).send({ title: 'x', assigneeIds: [w.outsider.id] }))
          .status,
      ).toBe(400);
      expect(
        (await w.member.b.post(inProject()).send({ title: 'x', labelIds: [foreignLabel.id] }))
          .status,
      ).toBe(400);
      const ok = await w.member.b
        .post(inProject())
        .send({ title: 'x', assigneeIds: [w.dev.id], labelIds: [myLabel.id] });
      expect(ok.status).toBe(201);
      expect(ok.body.task.assignees.map((a: { name: string }) => a.name)).toEqual(['Dev']);
      expect(ok.body.task.labels.map((l: { name: string }) => l.name)).toEqual(['mine']);
      expect(await prisma.task.count()).toBe(1); // the rejected ones were not half-created
    });

    it('supports subtasks one level deep, inside the same project', async () => {
      const parent = await task({ title: 'Parent' });
      const child = await task({ title: 'Child', parentTaskId: parent.id, status: 'COMPLETED' });
      const grandchild = await w.member.b
        .post(inProject())
        .send({ title: 'Nope', parentTaskId: child.id });
      expect(grandchild.status).toBe(400);
      const otherProject = await mkProject(w.pm, w.org.id, w.workspace.id, 'Other Project');
      const cross = await w.member.b
        .post(`${org()}/projects/${otherProject.id}/tasks`)
        .send({ title: 'x', parentTaskId: parent.id });
      expect(cross.status).toBe(400);

      const detail = (await w.member.b.get(one(parent.id))).body.task;
      expect(detail).toMatchObject({ subtaskCount: 1, subtasksCompleted: 1 });
      expect(detail.subtasks[0]).toMatchObject({ title: 'Child', parentTaskId: parent.id });
      // the board (top-level list) hides subtasks unless asked
      expect((await w.member.b.get(inProject())).body.total).toBe(1);
      expect((await w.member.b.get(`${inProject()}?includeSubtasks=true`)).body.total).toBe(2);
    });
  });

  // ============================================================== updating
  describe('updating and history', () => {
    it('changes fields and records each change in the history', async () => {
      const t = await task({ title: 'Original' });
      const res = await w.dev.b.patch(one(t.id)).send({
        title: 'Renamed',
        priority: 'HIGH',
        dueDate: isoDay(7),
        description: 'Details here',
      });
      expect(res.body.task).toMatchObject({
        title: 'Renamed',
        priority: 'HIGH',
        dueDate: isoDay(7),
        description: 'Details here',
      });

      const history = (await w.viewer.b.get(`${one(t.id)}/history`)).body.history;
      const byField = Object.fromEntries(history.map((h: { field: string }) => [h.field, h]));
      expect(byField.title).toMatchObject({
        oldValue: 'Original',
        newValue: 'Renamed',
        actor: { name: 'Dev' },
      });
      expect(byField.priority).toMatchObject({ oldValue: 'MEDIUM', newValue: 'HIGH' });
      expect(byField.dueDate).toMatchObject({ oldValue: null, newValue: isoDay(7) });
      // long text is not copied into history, only the fact that it changed
      expect(byField.description).toMatchObject({ newValue: 'updated' });
      expect(JSON.stringify(history)).not.toContain('Details here');
    });

    it('writes no history for a request that changes nothing', async () => {
      const t = await task({ title: 'Same' });
      await w.member.b.patch(one(t.id)).send({ title: 'Same', priority: 'MEDIUM' });
      expect((await w.member.b.get(`${one(t.id)}/history`)).body.history).toHaveLength(0);
    });

    it('sets and clears completedAt as the status changes, and moves the task to the bottom of its new column', async () => {
      const a = await task({ title: 'A' });
      const b = await task({ title: 'B', status: 'IN_PROGRESS' });
      const done = await w.member.b.patch(one(a.id)).send({ status: 'IN_PROGRESS' });
      expect(await columnOrder(w.member, w.org.id, project.id, 'IN_PROGRESS')).toEqual([
        b.id,
        a.id,
      ]);
      expect(done.body.task.completedAt).toBeNull();
      const completed = await w.member.b.patch(one(a.id)).send({ status: 'COMPLETED' });
      expect(completed.body.task.completedAt).not.toBeNull();
      const reopened = await w.member.b.patch(one(a.id)).send({ status: 'TODO' });
      expect(reopened.body.task.completedAt).toBeNull();
      const feed = (
        await w.viewer.b.get(`${org()}/projects/${project.id}/activity`)
      ).body.items.map((i: { type: string }) => i.type);
      expect(feed).toEqual(
        expect.arrayContaining(['task.created', 'task.status_changed', 'task.completed']),
      );
    });

    it('refuses protected fields and Viewers', async () => {
      const t = await task();
      for (const body of [
        { projectId: project.id },
        { number: 99 },
        { organizationId: w.otherOrg.id },
        { createdById: w.viewer.id },
        { completedAt: isoDay() },
      ]) {
        expect((await w.member.b.patch(one(t.id)).send(body)).status).toBe(400);
      }
      expect((await w.viewer.b.patch(one(t.id)).send({ title: 'Nope' })).status).toBe(403);
    });
  });

  // =================================================================== move
  describe('moving cards (drag and drop)', () => {
    it('reorders inside a column and moves between columns', async () => {
      const [a, b, c] = [
        await task({ title: 'A' }),
        await task({ title: 'B' }),
        await task({ title: 'C' }),
      ];
      expect(await columnOrder(w.member, w.org.id, project.id, 'TODO')).toEqual([a.id, b.id, c.id]);

      await move(c.id, { status: 'TODO', afterTaskId: a.id }); // A C B
      expect(await columnOrder(w.member, w.org.id, project.id, 'TODO')).toEqual([a.id, c.id, b.id]);
      await move(b.id, { status: 'TODO', beforeTaskId: a.id }); // B A C
      expect(await columnOrder(w.member, w.org.id, project.id, 'TODO')).toEqual([b.id, a.id, c.id]);

      const moved = await move(a.id, { status: 'IN_REVIEW' });
      expect(moved.body.task.status).toBe('IN_REVIEW');
      expect(await columnOrder(w.member, w.org.id, project.id, 'TODO')).toEqual([b.id, c.id]);
      expect(await columnOrder(w.member, w.org.id, project.id, 'IN_REVIEW')).toEqual([a.id]);
    });

    it('records column changes and completion when dragging to Completed', async () => {
      const t = await task();
      const res = await move(t.id, { status: 'COMPLETED' });
      expect(res.body.task.completedAt).not.toBeNull();
      const history = (await w.member.b.get(`${one(t.id)}/history`)).body.history;
      expect(history[0]).toMatchObject({
        field: 'status',
        oldValue: 'TODO',
        newValue: 'COMPLETED',
      });
    });

    it('rejects a neighbour that is not in the destination column', async () => {
      const a = await task({ title: 'A' });
      const b = await task({ title: 'B', status: 'IN_PROGRESS' });
      expect((await move(a.id, { status: 'TODO', afterTaskId: b.id })).status).toBe(400);
      expect(
        (await move(a.id, { status: 'TODO', afterTaskId: '00000000-0000-4000-8000-000000000000' }))
          .status,
      ).toBe(400);
    });

    it('keeps the order correct through dozens of insertions at the same spot (forces renumbering)', async () => {
      const first = await task({ title: 'first' });
      const last = await task({ title: 'last' });
      const inserted: string[] = [];
      for (let i = 0; i < 45; i++) {
        const t = await task({ title: `n${i}` });
        await move(t.id, { status: 'TODO', afterTaskId: first.id });
        inserted.push(t.id);
      }
      const order = await columnOrder(w.member, w.org.id, project.id, 'TODO');
      expect(order).toEqual([first.id, ...inserted.reverse(), last.id]);
      const positions = (await prisma.task.findMany({ where: { projectId: project.id } })).map(
        (t) => t.position,
      );
      expect(new Set(positions).size).toBe(positions.length); // no two cards share a position
    }, 120_000);

    it('lets only people with write access move cards', async () => {
      const t = await task();
      // Permissions are checked BEFORE the request body, so a Viewer gets 403 either way
      // (they learn nothing about what a valid request looks like).
      expect((await w.viewer.b.post(`${one(t.id)}/move`).send({ status: 'DONE' })).status).toBe(
        403,
      );
      expect(
        (await w.viewer.b.post(`${one(t.id)}/move`).send({ status: 'COMPLETED' })).status,
      ).toBe(403);
      expect((await w.member.b.post(`${one(t.id)}/move`).send({ status: 'DONE' })).status).toBe(
        400,
      ); // a writer with a bad request does get a validation error
      expect((await prisma.task.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('TODO');
    });
  });

  // =================================================================== delete
  describe('deleting', () => {
    it('lets the creator or a project manager delete, and nobody else', async () => {
      const t = await task();
      expect((await w.dev.b.delete(one(t.id))).status).toBe(403); // not creator, not PM
      expect((await w.viewer.b.delete(one(t.id))).status).toBe(403);
      expect((await w.member.b.delete(one(t.id))).status).toBe(204); // creator
      const t2 = await task();
      expect((await w.pm.b.delete(one(t2.id))).status).toBe(204); // project manager
      expect(await prisma.task.count()).toBe(0);
    });

    it('deletes subtasks and comments with the task and records it', async () => {
      const parent = await task({ title: 'Parent' });
      await task({ title: 'Child', parentTaskId: parent.id });
      await w.member.b.post(`${one(parent.id)}/comments`).send({ body: 'hello' });
      await w.member.b.delete(one(parent.id));
      expect(await prisma.task.count()).toBe(0);
      expect(await prisma.taskComment.count()).toBe(0);
      const feed = (await w.viewer.b.get(`${org()}/projects/${project.id}/activity`)).body.items;
      expect(feed.find((i: { type: string }) => i.type === 'task.deleted').metadata).toMatchObject({
        title: 'Parent',
        subtasksDeleted: 1,
      });
    });
  });

  // ======================================================= assignees, labels
  describe('assignees and labels', () => {
    it('sets, replaces and clears assignees, with history', async () => {
      const t = await task();
      const url = `${one(t.id)}/assignees`;
      let res = await w.member.b.put(url).send({ userIds: [w.dev.id, w.pm.id] });
      expect(res.body.task.assignees.map((a: { name: string }) => a.name).sort()).toEqual([
        'Dev',
        'Priya',
      ]);
      res = await w.member.b.put(url).send({ userIds: [w.dev.id] });
      expect(res.body.task.assignees).toHaveLength(1);
      res = await w.member.b.put(url).send({ userIds: [] });
      expect(res.body.task.assignees).toHaveLength(0);
      expect((await w.member.b.put(url).send({ userIds: [w.outsider.id] })).status).toBe(400);
      const history = (await w.member.b.get(`${one(t.id)}/history`)).body.history.filter(
        (h: { field: string }) => h.field === 'assignees',
      );
      expect(history.length).toBe(3);
      expect((await w.viewer.b.put(url).send({ userIds: [w.dev.id] })).status).toBe(403);
    });

    it('sets labels from this project only', async () => {
      const t = await task();
      const a = await mkLabel(w.pm, w.org.id, project.id, 'bug');
      const b = await mkLabel(w.pm, w.org.id, project.id, 'ui', '#3b82f6');
      const other = await mkProject(w.pm, w.org.id, w.workspace.id, 'Other Project');
      const foreign = await mkLabel(w.pm, w.org.id, other.id, 'foreign');
      const url = `${one(t.id)}/labels`;
      const res = await w.member.b.put(url).send({ labelIds: [a.id, b.id] });
      expect(res.body.task.labels.map((l: { name: string }) => l.name).sort()).toEqual([
        'bug',
        'ui',
      ]);
      expect((await w.member.b.put(url).send({ labelIds: [foreign.id] })).status).toBe(400);
      await w.pm.b.delete(`${org()}/projects/${project.id}/labels/${a.id}`);
      expect(
        (await w.member.b.get(one(t.id))).body.task.labels.map((l: { name: string }) => l.name),
      ).toEqual(['ui']);
    });
  });

  // =============================================================== dependencies
  describe('dependencies', () => {
    const dep = (id: string, on: string) =>
      w.member.b.post(`${one(id)}/dependencies`).send({ dependsOnTaskId: on });

    it('links tasks, marks blocked work, and unblocks it when the blocker finishes', async () => {
      const blocker = await task({ title: 'Blocker' });
      const blocked = await task({ title: 'Blocked' });
      const res = await dep(blocked.id, blocker.id);
      expect(res.body.task.blockedBy).toEqual([
        expect.objectContaining({ id: blocker.id, key: blocker.key }),
      ]);
      expect((await w.member.b.get(one(blocker.id))).body.task.blocking[0].id).toBe(blocked.id);
      expect((await w.member.b.get(one(blocked.id))).body.task.blocked).toBe(true);

      await w.member.b.patch(one(blocker.id)).send({ status: 'COMPLETED' });
      expect((await w.member.b.get(one(blocked.id))).body.task.blocked).toBe(false);

      const removed = await w.member.b.delete(`${one(blocked.id)}/dependencies/${blocker.id}`);
      expect(removed.body.task.blockedBy).toHaveLength(0);
      expect(
        (await w.member.b.delete(`${one(blocked.id)}/dependencies/${blocker.id}`)).status,
      ).toBe(404);
    });

    it('refuses self-links, duplicates and links across projects', async () => {
      const a = await task({ title: 'A' });
      const b = await task({ title: 'B' });
      const other = await mkProject(w.pm, w.org.id, w.workspace.id, 'Other Project');
      const elsewhere = await mkTask(w.member, w.org.id, other.id);
      expect((await dep(a.id, a.id)).status).toBe(400);
      expect((await dep(a.id, elsewhere.id)).status).toBe(400);
      expect((await dep(a.id, b.id)).status).toBe(201);
      expect((await dep(a.id, b.id)).status).toBe(409);
    });

    it('detects circular dependencies, direct and indirect', async () => {
      const [a, b, c] = [
        await task({ title: 'A' }),
        await task({ title: 'B' }),
        await task({ title: 'C' }),
      ];
      expect((await dep(a.id, b.id)).status).toBe(201); // A blocked by B
      expect((await dep(b.id, a.id)).status).toBe(409); // B blocked by A would loop
      expect((await dep(b.id, c.id)).status).toBe(201); // B blocked by C
      const loop = await dep(c.id, a.id); // C blocked by A: A->B->C->A
      expect(loop.status).toBe(409);
      expect(loop.body.message).toMatch(/circular/i);
      expect(await prisma.taskDependency.count()).toBe(2);
    });
  });

  // ================================================== listing, filters, search
  describe('listing, filtering, searching', () => {
    async function seed() {
      const bug = await mkLabel(w.pm, w.org.id, project.id, 'bug');
      const a = await task({
        title: 'Fix login bug',
        priority: 'CRITICAL',
        status: 'IN_PROGRESS',
        dueDate: isoDay(-3),
        assigneeIds: [w.dev.id],
        labelIds: [bug.id],
      });
      const b = await task({
        title: 'Write docs',
        priority: 'LOW',
        status: 'TODO',
        dueDate: isoDay(5),
        description: 'Explain the login flow',
        assigneeIds: [w.member.id],
      });
      const c = await task({
        title: 'Deploy',
        priority: 'HIGH',
        status: 'COMPLETED',
        dueDate: isoDay(-10),
      });
      const d = await task({ title: 'Refactor', priority: 'MEDIUM', status: 'BACKLOG' });
      return { a, b, c, d, bug };
    }
    const titles = async (qs: string, user = w.member) =>
      (await user.b.get(`${inProject()}${qs}`)).body.items.map((t: { title: string }) => t.title);

    it('filters by status, priority, labels and assignee', async () => {
      const { bug } = await seed();
      expect(await titles('?status=IN_PROGRESS,TODO')).toEqual(['Fix login bug', 'Write docs']);
      expect(await titles('?priority=CRITICAL,HIGH&sort=number')).toEqual([
        'Fix login bug',
        'Deploy',
      ]);
      expect(await titles(`?labelId=${bug.id}`)).toEqual(['Fix login bug']);
      expect(await titles('?assignee=unassigned&sort=number')).toEqual(['Deploy', 'Refactor']);
      expect(await titles(`?assignee=${w.dev.id}`)).toEqual(['Fix login bug']);
      expect(await titles('?assignee=me', w.member)).toEqual(['Write docs']);
      expect(await titles('?assignee=me', w.dev)).toEqual(['Fix login bug']);
    });

    it('filters by due date and finds overdue work (not counting finished tasks)', async () => {
      await seed();
      expect(await titles('?overdue=true')).toEqual(['Fix login bug']);
      expect(await titles(`?dueBefore=${isoDay(0)}&sort=dueDate`)).toEqual([
        'Deploy',
        'Fix login bug',
      ]);
      expect(await titles(`?dueAfter=${isoDay(0)}`)).toEqual(['Write docs']);
    });

    it('searches title, description and task keys, ignoring case', async () => {
      await seed();
      expect(await titles('?q=LOGIN&sort=number')).toEqual(['Fix login bug', 'Write docs']); // title + description
      expect(await titles('?q=deploy')).toEqual(['Deploy']);
      expect(await titles('?q=pt-4')).toEqual(['Refactor']); // by key
      expect(await titles('?q=%25')).toEqual([]); // a percent sign is just text, not a wildcard
    });

    it('sorts, with tasks that have no due date last, and paginates', async () => {
      await seed();
      expect(await titles('?sort=dueDate&order=asc')).toEqual([
        'Deploy',
        'Fix login bug',
        'Write docs',
        'Refactor',
      ]);
      expect(await titles('?sort=priority&order=desc')).toEqual([
        'Fix login bug',
        'Deploy',
        'Refactor',
        'Write docs',
      ]);
      const page2 = (await w.member.b.get(`${inProject()}?sort=number&limit=3&page=2`)).body;
      expect(page2).toMatchObject({ total: 4, page: 2, limit: 3 });
      expect(page2.items.map((t: { title: string }) => t.title)).toEqual(['Refactor']);
    });

    it('rejects invalid query values', async () => {
      for (const qs of [
        '?status=NOPE',
        '?priority=URGENT',
        '?assignee=bob',
        '?dueBefore=tomorrow',
        '?sort=hacker',
        '?limit=9999',
        '?page=0',
        '?overdue=maybe',
      ]) {
        expect((await w.member.b.get(`${inProject()}${qs}`)).status).toBe(400);
      }
    });

    it('lists "my tasks" across projects and hides archived projects', async () => {
      const second = await mkProject(w.pm, w.org.id, w.workspace.id, 'Second Project');
      const archived = await mkProject(w.pm, w.org.id, w.workspace.id, 'Old Project');
      await mkTask(w.member, w.org.id, project.id, { title: 'In first', assigneeIds: [w.dev.id] });
      await mkTask(w.member, w.org.id, second.id, { title: 'In second', assigneeIds: [w.dev.id] });
      await mkTask(w.member, w.org.id, archived.id, {
        title: 'In archived',
        assigneeIds: [w.dev.id],
      });
      await w.pm.b.post(`${org()}/projects/${archived.id}/archive`);
      const mine = (await w.dev.b.get(`${org()}/tasks?assignee=me&sort=number`)).body;
      expect(mine.items.map((t: { title: string }) => t.title).sort()).toEqual([
        'In first',
        'In second',
      ]);
      expect(mine.items[0]).toHaveProperty('projectName');
      // but the archived project's own list still shows its tasks
      expect((await w.dev.b.get(`${org()}/projects/${archived.id}/tasks`)).body.total).toBe(1);
    });

    it('shows comment and subtask counts in the list', async () => {
      const t = await task({ title: 'Busy' });
      await w.member.b.post(`${one(t.id)}/comments`).send({ body: 'one' });
      await w.member.b.post(`${one(t.id)}/comments`).send({ body: 'two' });
      await task({ title: 'Sub', parentTaskId: t.id });
      const item = (await w.member.b.get(inProject())).body.items[0];
      expect(item).toMatchObject({
        title: 'Busy',
        commentCount: 2,
        subtaskCount: 1,
        subtasksCompleted: 0,
      });
    });
  });

  // ================================================================= comments
  describe('comments', () => {
    it('lets writers comment, lists oldest first, and shows the author', async () => {
      const t = await task();
      const url = `${one(t.id)}/comments`;
      await w.dev.b.post(url).send({ body: 'first' });
      await w.pm.b.post(url).send({ body: 'second' });
      expect((await w.viewer.b.post(url).send({ body: 'nope' })).status).toBe(403);
      const list = (await w.viewer.b.get(url)).body.comments;
      expect(
        list.map((c: { body: string; author: { name: string } }) => `${c.author.name}: ${c.body}`),
      ).toEqual(['Dev: first', 'Priya: second']);
      expect((await w.dev.b.post(url).send({ body: '   ' })).status).toBe(400);
      expect((await w.dev.b.post(url).send({ body: 'x'.repeat(5001) })).status).toBe(400);
    });

    it('lets only the author edit, and the author or a project manager delete', async () => {
      const t = await task();
      const url = `${one(t.id)}/comments`;
      const c = (await w.dev.b.post(url).send({ body: 'mine' })).body.comment;
      expect((await w.member.b.patch(`${url}/${c.id}`).send({ body: 'hijack' })).status).toBe(403);
      expect((await w.pm.b.patch(`${url}/${c.id}`).send({ body: 'hijack' })).status).toBe(403); // even managers cannot edit others' words
      const edited = await w.dev.b.patch(`${url}/${c.id}`).send({ body: 'edited' });
      expect(edited.body.comment).toMatchObject({ body: 'edited' });
      expect(edited.body.comment.editedAt).not.toBeNull();
      expect((await w.member.b.delete(`${url}/${c.id}`)).status).toBe(403);
      expect((await w.pm.b.delete(`${url}/${c.id}`)).status).toBe(204); // moderation
      const c2 = (await w.dev.b.post(url).send({ body: 'again' })).body.comment;
      expect((await w.dev.b.delete(`${url}/${c2.id}`)).status).toBe(204);
    });

    it('cannot reach a comment through the wrong task', async () => {
      const a = await task({ title: 'A' });
      const b = await task({ title: 'B' });
      const c = (await w.dev.b.post(`${one(a.id)}/comments`).send({ body: 'on A' })).body.comment;
      expect(
        (await w.dev.b.patch(`${one(b.id)}/comments/${c.id}`).send({ body: 'moved' })).status,
      ).toBe(404);
      expect((await w.dev.b.delete(`${one(b.id)}/comments/${c.id}`)).status).toBe(404);
    });
  });

  // ===================================================== archived = read-only
  describe('archived projects are read-only', () => {
    it('blocks every change but still allows reading', async () => {
      const t = await task();
      const other = await task({ title: 'Other' });
      await w.member.b.post(`${one(t.id)}/comments`).send({ body: 'before' });
      await w.pm.b.post(`${org()}/projects/${project.id}/archive`);

      expect((await w.member.b.post(inProject()).send({ title: 'new' })).status).toBe(409);
      expect((await w.member.b.patch(one(t.id)).send({ title: 'x' })).status).toBe(409);
      expect((await move(t.id, { status: 'COMPLETED' })).status).toBe(409);
      expect((await w.member.b.delete(one(t.id))).status).toBe(409);
      expect(
        (await w.member.b.put(`${one(t.id)}/assignees`).send({ userIds: [w.dev.id] })).status,
      ).toBe(409);
      expect((await w.member.b.post(`${one(t.id)}/comments`).send({ body: 'late' })).status).toBe(
        409,
      );
      expect(
        (await w.member.b.post(`${one(t.id)}/dependencies`).send({ dependsOnTaskId: other.id }))
          .status,
      ).toBe(409);

      expect((await w.member.b.get(one(t.id))).status).toBe(200);
      expect((await w.member.b.get(`${one(t.id)}/comments`)).body.comments).toHaveLength(1);
      await w.pm.b.post(`${org()}/projects/${project.id}/unarchive`);
      expect((await w.member.b.patch(one(t.id)).send({ title: 'works again' })).status).toBe(200);
    });
  });

  // ================================================================ isolation
  describe('tenant isolation: an outsider reaches NOTHING', () => {
    const zero = '00000000-0000-4000-8000-000000000000';
    it.each([
      ['GET', '/tasks', undefined],
      ['GET', '/tasks/TID', undefined],
      ['PATCH', '/tasks/TID', { title: 'Hacked' }],
      ['DELETE', '/tasks/TID', undefined],
      ['POST', '/tasks/TID/move', { status: 'COMPLETED' }],
      ['PUT', '/tasks/TID/assignees', { userIds: [] }],
      ['PUT', '/tasks/TID/labels', { labelIds: [] }],
      ['POST', '/tasks/TID/dependencies', { dependsOnTaskId: zero }],
      ['DELETE', `/tasks/TID/dependencies/${zero}`, undefined],
      ['GET', '/tasks/TID/history', undefined],
      ['GET', '/tasks/TID/comments', undefined],
      ['POST', '/tasks/TID/comments', { body: 'x' }],
      ['PATCH', `/tasks/TID/comments/${zero}`, { body: 'x' }],
      ['DELETE', `/tasks/TID/comments/${zero}`, undefined],
    ] as const)('%s /organizations/:orgId%s -> 404', async (method, suffix, body) => {
      const t = await task();
      const url = `${org()}${suffix.replace('TID', t.id)}`;
      const req =
        w.outsider.b[method.toLowerCase() as 'get' | 'post' | 'patch' | 'put' | 'delete'](url);
      const res = await (body ? req.send(body) : req);
      expect(res.status).toBe(404);
    });

    it('cannot touch another organization’s task through your own organization’s URL', async () => {
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Globex Secret',
      );
      const theirTask = await mkTask(w.outsider, w.otherOrg.id, theirProject.id, {
        title: 'Confidential',
      });
      const mine = await task({ title: 'Mine' });
      for (const u of [w.owner, w.admin, w.pm, w.member]) {
        expect((await u.b.get(one(theirTask.id))).status).toBe(404);
        expect((await u.b.patch(one(theirTask.id)).send({ title: 'Stolen' })).status).toBe(404);
        expect((await u.b.delete(one(theirTask.id))).status).toBe(404);
        expect((await u.b.post(`${one(theirTask.id)}/comments`).send({ body: 'spy' })).status).toBe(
          404,
        );
        expect(
          (await u.b.put(`${one(mine.id)}/assignees`).send({ userIds: [w.outsider.id] })).status,
        ).toBe(400);
        expect(
          (await u.b.post(`${one(mine.id)}/dependencies`).send({ dependsOnTaskId: theirTask.id }))
            .status,
        ).toBe(400);
      }
      const stored = await prisma.task.findUniqueOrThrow({ where: { id: theirTask.id } });
      expect(stored.title).toBe('Confidential');
      // searches never leak it either
      const found = (await w.owner.b.get(`${org()}/tasks?q=Confidential&includeSubtasks=true`))
        .body;
      expect(found.total).toBe(0);
      expect(await prisma.taskComment.count()).toBe(0);
    });
  });
});
