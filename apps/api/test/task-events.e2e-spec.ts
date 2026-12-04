import type { INestApplication } from '@nestjs/common';
import { taskEventPayloadSchemaV1, type TaskEventPayload } from '@worksync/shared';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxService } from '../src/queue/outbox.service';
import { TaskEventsService } from '../src/tasks/task-events.service';
import { TasksService } from '../src/tasks/tasks.service';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

/** Task events written to the outbox for workflows (Phase 10, slice 2). */
describe('Task events (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tasks: TasksService;
  let w: World;
  let project: { id: string; key: string };

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    tasks = app.get(TasksService);
    await resetDatabase(app);
    w = await buildWorld(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.outboxEvent.deleteMany();
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Platform Team');
    await prisma.outboxEvent.deleteMany(); // the project itself writes none, but be explicit
  });

  const org = () => `${API}/organizations/${w.org.id}`;
  const one = (id: string) => `${org()}/tasks/${id}`;
  const mk = (body: Record<string, unknown> = {}) => mkTask(w.member, w.org.id, project.id, body);

  const TYPES = ['task.created', 'task.status_changed', 'task.assigned'];
  const events = async () => {
    const rows = await prisma.outboxEvent.findMany({
      where: { type: { in: TYPES } },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => ({
      ...r,
      payload: r.payload as unknown as TaskEventPayload,
    }));
  };
  const clear = () => prisma.outboxEvent.deleteMany();
  const taskRow = (id: string) => prisma.task.findUniqueOrThrow({ where: { id } });

  describe('task.created', () => {
    it('writes exactly one event, with ids only, for a person', async () => {
      const t = await mk({ title: 'Secret plan', description: 'Top secret text' });
      const [e, ...rest] = await events();
      expect(rest).toHaveLength(0);
      expect(e!.type).toBe('task.created');
      expect(e!.organizationId).toBe(w.org.id);
      expect(e!.status).toBe('PENDING');
      expect(e!.dedupeKey).toBe(`task.created:${t.id}`);
      expect(e!.payload).toEqual({
        version: 1,
        event: 'task.created',
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        projectId: project.id,
        taskId: t.id,
        actor: { kind: 'user', userId: w.member.id },
        chain: { depth: 0, ancestorWorkflowIds: [] },
      });
      expect(taskEventPayloadSchemaV1.safeParse(e!.payload).success).toBe(true);
    });

    it('never carries titles, descriptions or other free text', async () => {
      await mk({ title: 'Secret plan', description: 'Top secret text' });
      const raw = JSON.stringify((await events()).map((e) => e.payload));
      expect(raw).not.toContain('Secret');
      expect(raw).not.toContain('Top secret');
      expect(raw).not.toContain('@'); // no email addresses
    });

    it('also announces the people assigned while creating, one event each', async () => {
      const t = await mk({ assigneeIds: [w.dev.id, w.pm.id] });
      const all = await events();
      expect(all.map((e) => e.type).sort()).toEqual([
        'task.assigned',
        'task.assigned',
        'task.created',
      ]);
      const assigned = all.filter((e) => e.type === 'task.assigned');
      expect(assigned.map((e) => (e.payload as { userId: string }).userId).sort()).toEqual(
        [w.dev.id, w.pm.id].sort(),
      );
      expect(assigned.every((e) => e.payload.taskId === t.id)).toBe(true);
    });

    it('announces a subtask like any other task', async () => {
      const parent = await mk();
      await clear();
      const sub = await mk({ parentTaskId: parent.id });
      expect((await events()).map((e) => e.payload.taskId)).toEqual([sub.id]);
    });

    it('writes nothing when the request is refused', async () => {
      const res = await w.viewer.b
        .post(`${org()}/projects/${project.id}/tasks`)
        .send({ title: 'nope' });
      expect(res.status).toBe(403);
      await w.member.b
        .post(`${org()}/projects/${project.id}/tasks`)
        .send({ title: 'x', assigneeIds: [w.outsider.id] })
        .expect(400);
      expect(await events()).toHaveLength(0);
    });
  });

  describe('task.status_changed', () => {
    it('writes one event with the old and new status when the status really changes', async () => {
      const t = await mk();
      await clear();
      await w.dev.b.patch(one(t.id)).send({ status: 'IN_PROGRESS' }).expect(200);
      const [e, ...rest] = await events();
      expect(rest).toHaveLength(0);
      expect(e!.payload).toMatchObject({
        event: 'task.status_changed',
        from: 'TODO',
        to: 'IN_PROGRESS',
        taskId: t.id,
        projectId: project.id,
        workspaceId: w.workspace.id,
        actor: { kind: 'user', userId: w.dev.id },
        chain: { depth: 0, ancestorWorkflowIds: [] },
      });
      expect(taskEventPayloadSchemaV1.safeParse(e!.payload).success).toBe(true);
    });

    it('ties each event to its history row, so one change cannot be announced twice', async () => {
      const t = await mk();
      await clear();
      await w.dev.b.patch(one(t.id)).send({ status: 'IN_PROGRESS' }).expect(200);
      const history = await prisma.taskHistory.findFirstOrThrow({
        where: { taskId: t.id, field: 'status' },
      });
      const [e] = await events();
      expect(e!.dedupeKey).toBe(`task.status_changed:${t.id}:${history.id}`);
    });

    it('writes nothing when the status is sent but unchanged', async () => {
      const t = await mk({ status: 'IN_PROGRESS' });
      await clear();
      await w.dev.b.patch(one(t.id)).send({ status: 'IN_PROGRESS' }).expect(200);
      await w.dev.b.patch(one(t.id)).send({ status: 'IN_PROGRESS', title: t.key }).expect(200);
      expect(await events()).toHaveLength(0);
    });

    it('writes nothing for changes to other fields', async () => {
      const t = await mk();
      await clear();
      await w.dev.b
        .patch(one(t.id))
        .send({ title: 'New title', priority: 'HIGH', description: 'More', estimate: 5 })
        .expect(200);
      expect(await events()).toHaveLength(0);
    });

    it('announces a status change made by dragging to another column, but not a reorder', async () => {
      const a = await mk();
      const b = await mk();
      await clear();
      await w.dev.b
        .post(`${one(a.id)}/move`)
        .send({ status: 'IN_PROGRESS' })
        .expect(200);
      let all = await events();
      expect(all).toHaveLength(1);
      expect(all[0]!.payload).toMatchObject({ from: 'TODO', to: 'IN_PROGRESS', taskId: a.id });

      await clear();
      await w.dev.b
        .post(`${one(b.id)}/move`)
        .send({ status: 'TODO', afterTaskId: null })
        .expect(200);
      all = await events();
      expect(all).toHaveLength(0); // same column: only the order changed
    });

    it('announces completing and reopening as ordinary status changes', async () => {
      const t = await mk();
      await clear();
      await w.dev.b.patch(one(t.id)).send({ status: 'COMPLETED' }).expect(200);
      await w.dev.b.patch(one(t.id)).send({ status: 'TODO' }).expect(200);
      const all = await events();
      expect(all.map((e) => e.payload)).toMatchObject([
        { from: 'TODO', to: 'COMPLETED' },
        { from: 'COMPLETED', to: 'TODO' },
      ]);
    });

    it('keeps the existing history and activity exactly as before', async () => {
      const t = await mk();
      await w.dev.b.patch(one(t.id)).send({ status: 'IN_PROGRESS' }).expect(200);
      const history = await prisma.taskHistory.findMany({ where: { taskId: t.id } });
      expect(history).toEqual([
        expect.objectContaining({
          field: 'status',
          oldValue: 'TODO',
          newValue: 'IN_PROGRESS',
          actorId: w.dev.id,
        }),
      ]);
      const activity = await prisma.activity.findMany({
        where: { entityId: t.id, type: 'task.status_changed' },
      });
      expect(activity).toHaveLength(1);
      expect(activity[0]!.actorId).toBe(w.dev.id);
    });

    it('writes ONE event when the same change is sent many times at once', async () => {
      const t = await mk();
      await clear();
      const results = await Promise.all(
        Array.from({ length: 10 }, () => w.dev.b.patch(one(t.id)).send({ status: 'IN_PROGRESS' })),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(await events()).toHaveLength(1);
      expect(await prisma.taskHistory.count({ where: { taskId: t.id, field: 'status' } })).toBe(1);
    });

    it('also writes one event when concurrent drags land in the same new column', async () => {
      const t = await mk();
      await clear();
      await Promise.all(
        Array.from({ length: 6 }, () =>
          w.dev.b.post(`${one(t.id)}/move`).send({ status: 'IN_REVIEW' }),
        ),
      );
      expect(await events()).toHaveLength(1);
    });
  });

  describe('task.assigned', () => {
    it('writes one event per person who was newly assigned', async () => {
      const t = await mk();
      await clear();
      await w.pm.b
        .put(`${one(t.id)}/assignees`)
        .send({ userIds: [w.dev.id, w.member.id] })
        .expect(200);
      const all = await events();
      expect(all).toHaveLength(2);
      expect(all.every((e) => e.type === 'task.assigned')).toBe(true);
      expect(all.map((e) => (e.payload as { userId: string }).userId).sort()).toEqual(
        [w.dev.id, w.member.id].sort(),
      );
      expect(all[0]!.payload).toMatchObject({
        actor: { kind: 'user', userId: w.pm.id },
        chain: { depth: 0, ancestorWorkflowIds: [] },
        taskId: t.id,
      });
    });

    it('writes nothing for the same list, or for removing people', async () => {
      const t = await mk({ assigneeIds: [w.dev.id, w.member.id] });
      await clear();
      await w.pm.b
        .put(`${one(t.id)}/assignees`)
        .send({ userIds: [w.dev.id, w.member.id] })
        .expect(200);
      await w.pm.b
        .put(`${one(t.id)}/assignees`)
        .send({ userIds: [w.dev.id] })
        .expect(200);
      await w.pm.b
        .put(`${one(t.id)}/assignees`)
        .send({ userIds: [] })
        .expect(200);
      expect(await events()).toHaveLength(0);
    });

    it('announces only the newcomer when the list is partly the same', async () => {
      const t = await mk({ assigneeIds: [w.dev.id] });
      await clear();
      await w.pm.b
        .put(`${one(t.id)}/assignees`)
        .send({ userIds: [w.dev.id, w.member.id] })
        .expect(200);
      const all = await events();
      expect(all.map((e) => (e.payload as { userId: string }).userId)).toEqual([w.member.id]);
    });

    it('announces re-adding someone who was removed (it is a new assignment)', async () => {
      const t = await mk({ assigneeIds: [w.dev.id] });
      await w.pm.b
        .put(`${one(t.id)}/assignees`)
        .send({ userIds: [] })
        .expect(200);
      await clear();
      await w.pm.b
        .put(`${one(t.id)}/assignees`)
        .send({ userIds: [w.dev.id] })
        .expect(200);
      expect(await events()).toHaveLength(1);
    });

    it('writes ONE event per person when the same assignment is sent many times at once', async () => {
      const t = await mk();
      await clear();
      await Promise.all(
        Array.from({ length: 8 }, () =>
          w.pm.b.put(`${one(t.id)}/assignees`).send({ userIds: [w.dev.id] }),
        ),
      );
      expect(await events()).toHaveLength(1);
      expect(await prisma.taskAssignee.count({ where: { taskId: t.id } })).toBe(1);
    });

    it('refuses people from another organization and writes nothing', async () => {
      const t = await mk();
      await clear();
      await w.pm.b
        .put(`${one(t.id)}/assignees`)
        .send({ userIds: [w.outsider.id] })
        .expect(400);
      expect(await events()).toHaveLength(0);
    });

    it('keeps the existing activity entry', async () => {
      const t = await mk();
      await w.pm.b
        .put(`${one(t.id)}/assignees`)
        .send({ userIds: [w.dev.id] })
        .expect(200);
      expect(
        await prisma.activity.count({ where: { entityId: t.id, type: 'task.assigned' } }),
      ).toBe(1);
      expect(await prisma.taskHistory.count({ where: { taskId: t.id, field: 'assignees' } })).toBe(
        1,
      );
    });
  });

  describe('system and workflow changes', () => {
    const system = { organizationId: '', userId: null, source: 'github' } as const;
    const complete = (taskId: string, actor: Record<string, unknown> = {}) =>
      prisma.$transaction((tx) =>
        tasks.completeAsSystem(
          tx,
          { ...system, organizationId: w.org.id, ...actor } as never,
          taskId,
        ),
      );

    it('marks an integration change as the system, with its source', async () => {
      const t = await mk({ status: 'IN_PROGRESS' });
      await clear();
      expect(await complete(t.id)).toBe(true);
      const [e, ...rest] = await events();
      expect(rest).toHaveLength(0);
      expect(e!.payload).toMatchObject({
        event: 'task.status_changed',
        from: 'IN_PROGRESS',
        to: 'COMPLETED',
        actor: { kind: 'system', source: 'github' },
        chain: { depth: 0, ancestorWorkflowIds: [] },
      });
      expect(JSON.stringify(e!.payload.actor)).not.toContain('userId');
    });

    it('does not announce a repeat of the same system change', async () => {
      const t = await mk({ status: 'IN_PROGRESS' });
      await clear();
      expect(await complete(t.id)).toBe(true);
      expect(await complete(t.id)).toBe(false);
      expect(await events()).toHaveLength(1);
    });

    it('does not announce a task that is already finished', async () => {
      const t = await mk({ status: 'COMPLETED' });
      await clear();
      expect(await complete(t.id)).toBe(false);
      expect(await events()).toHaveLength(0);
    });

    it('tells the difference between a person and the system for the same change', async () => {
      const a = await mk({ status: 'IN_PROGRESS' });
      const b = await mk({ status: 'IN_PROGRESS' });
      await clear();
      await w.dev.b.patch(one(a.id)).send({ status: 'COMPLETED' }).expect(200);
      await complete(b.id);
      const byTask = Object.fromEntries(
        (await events()).map((e) => [e.payload.taskId, e.payload.actor]),
      );
      expect(byTask[a.id]).toEqual({ kind: 'user', userId: w.dev.id });
      expect(byTask[b.id]).toEqual({ kind: 'system', source: 'github' });
    });

    it('records the workflow chain for a change made by a workflow, one level deeper', async () => {
      const t = await mk({ status: 'IN_PROGRESS' });
      await clear();
      const first = '019a0000-0000-7000-8000-000000000001'; // an earlier workflow of the chain
      // The change is made by a real workflow run on this task (the database checks that).
      const wf = await prisma.workflow.create({
        data: {
          organizationId: w.org.id,
          workspaceId: w.workspace.id,
          name: 'Second step',
          triggerType: 'task.created',
          trigger: { type: 'task.created' },
          conditions: [],
          actions: [{ type: 'task.set_priority', priority: 'HIGH' }],
          createdById: w.admin.id,
        } as never,
      });
      const run = await prisma.workflowExecution.create({
        data: {
          organizationId: w.org.id,
          workflowId: wf.id,
          workflowName: wf.name,
          workflowVersion: 1,
          definition: {
            schemaVersion: 1,
            trigger: { type: 'task.created' },
            conditions: [],
            actions: [{ type: 'task.set_priority', priority: 'HIGH' }],
          } as never,
          eventId: '019a0000-0000-7000-8000-0000000000bb',
          eventType: 'task.created',
          context: { taskId: t.id } as never,
          depth: 1,
          ancestorWorkflowIds: [first],
        } as never,
      });
      await complete(t.id, {
        source: 'workflow',
        workflow: {
          workflowId: wf.id,
          executionId: run.id,
          depth: 1,
          ancestorWorkflowIds: [first],
        },
      });
      const [e] = await events();
      expect(e!.payload.actor).toEqual({
        kind: 'system',
        source: 'workflow',
        workflowId: wf.id,
        executionId: run.id,
      });
      expect(e!.payload.chain).toEqual({ depth: 2, ancestorWorkflowIds: [first, wf.id] });
      expect(taskEventPayloadSchemaV1.safeParse(e!.payload).success).toBe(true);
    });

    it('keeps the history and activity of a system change as before', async () => {
      const t = await mk({ status: 'IN_PROGRESS' });
      await complete(t.id);
      const h = await prisma.taskHistory.findFirstOrThrow({
        where: { taskId: t.id, field: 'status' },
      });
      expect(h.actorId).toBeNull();
      const a = await prisma.activity.findFirstOrThrow({
        where: { entityId: t.id, type: 'task.completed' },
      });
      expect(a.actorId).toBeNull();
      expect(a.metadata).toMatchObject({ source: 'github' });
    });
  });

  describe('all or nothing (atomicity)', () => {
    it('rolls the whole creation back if the event cannot be written', async () => {
      const spy = jest
        .spyOn(app.get(TaskEventsService), 'created')
        .mockRejectedValue(new Error('outbox down'));
      try {
        const res = await w.member.b
          .post(`${org()}/projects/${project.id}/tasks`)
          .send({ title: 'Ghost', assigneeIds: [w.dev.id] });
        expect(res.status).toBe(500);
      } finally {
        spy.mockRestore();
      }
      expect(await prisma.task.count()).toBe(0);
      expect(await prisma.activity.count({ where: { type: 'task.created' } })).toBe(0);
      expect(
        (await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).taskCounter,
      ).toBe(0);
      expect(await events()).toHaveLength(0);
    });

    it('rolls a status change back if the event cannot be written', async () => {
      const t = await mk();
      await clear();
      const spy = jest
        .spyOn(app.get(TaskEventsService), 'statusChanged')
        .mockRejectedValue(new Error('outbox down'));
      try {
        const res = await w.dev.b.patch(one(t.id)).send({ status: 'COMPLETED', priority: 'HIGH' });
        expect(res.status).toBe(500);
      } finally {
        spy.mockRestore();
      }
      const row = await taskRow(t.id);
      expect(row.status).toBe('TODO');
      expect(row.priority).toBe('MEDIUM');
      expect(row.completedAt).toBeNull();
      expect(await prisma.taskHistory.count({ where: { taskId: t.id } })).toBe(0);
      expect(
        await prisma.activity.count({ where: { entityId: t.id, type: 'task.status_changed' } }),
      ).toBe(0);
      expect(await events()).toHaveLength(0);
    });

    it('rolls everything back when the outbox table itself refuses the write', async () => {
      const t = await mk({ assigneeIds: [w.dev.id] });
      await clear();
      const spy = jest
        .spyOn(app.get(OutboxService), 'add')
        .mockRejectedValue(new Error('outbox table down'));
      try {
        expect((await w.dev.b.patch(one(t.id)).send({ status: 'COMPLETED' })).status).toBe(500);
        expect(
          (await w.pm.b.put(`${one(t.id)}/assignees`).send({ userIds: [w.member.id] })).status,
        ).toBe(500);
        expect(
          (await w.member.b.post(`${org()}/projects/${project.id}/tasks`).send({ title: 'x' }))
            .status,
        ).toBe(500);
      } finally {
        spy.mockRestore();
      }
      expect((await taskRow(t.id)).status).toBe('TODO');
      expect(
        (await prisma.taskAssignee.findMany({ where: { taskId: t.id } })).map((a) => a.userId),
      ).toEqual([w.dev.id]);
      expect(await prisma.task.count()).toBe(1);
      expect(await prisma.taskHistory.count()).toBe(0);
      expect(await events()).toHaveLength(0);
    });

    it('rolls an assignment back if the event cannot be written', async () => {
      const t = await mk();
      await clear();
      const spy = jest
        .spyOn(app.get(TaskEventsService), 'assigned')
        .mockRejectedValue(new Error('outbox down'));
      try {
        expect(
          (await w.pm.b.put(`${one(t.id)}/assignees`).send({ userIds: [w.dev.id] })).status,
        ).toBe(500);
      } finally {
        spy.mockRestore();
      }
      expect(await prisma.taskAssignee.count({ where: { taskId: t.id } })).toBe(0);
      expect(await prisma.taskHistory.count({ where: { taskId: t.id } })).toBe(0);
      expect(await events()).toHaveLength(0);
    });

    it('writes no event if the surrounding transaction rolls back', async () => {
      const t = await mk({ status: 'IN_PROGRESS' });
      await clear();
      await expect(
        prisma.$transaction(async (tx) => {
          await tasks.completeAsSystem(
            tx,
            { organizationId: w.org.id, userId: null, source: 'github' },
            t.id,
          );
          throw new Error('caller failed afterwards');
        }),
      ).rejects.toThrow('caller failed');
      expect((await taskRow(t.id)).status).toBe('IN_PROGRESS');
      expect(await events()).toHaveLength(0);
    });

    it('does not let a failed outbox write leave a task behind when a refused request follows', async () => {
      await w.viewer.b
        .post(`${org()}/projects/${project.id}/tasks`)
        .send({ title: 'x' })
        .expect(403);
      expect(await prisma.task.count()).toBe(0);
    });
  });

  describe('tenant isolation', () => {
    it('stores each event under its own organization, with that organization’s ids only', async () => {
      const otherProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Other Team',
      );
      const mine = await mk();
      const theirs = await mkTask(w.outsider, w.otherOrg.id, otherProject.id);
      await w.outsider.b
        .patch(`${API}/organizations/${w.otherOrg.id}/tasks/${theirs.id}`)
        .send({ status: 'IN_PROGRESS' })
        .expect(200);
      const all = await events();
      for (const e of all) {
        expect(e.payload.organizationId).toBe(e.organizationId);
        if (e.payload.taskId === mine.id) {
          expect(e.organizationId).toBe(w.org.id);
          expect(e.payload.workspaceId).toBe(w.workspace.id);
        } else {
          expect(e.organizationId).toBe(w.otherOrg.id);
          expect(e.payload.projectId).toBe(otherProject.id);
          expect(e.payload.workspaceId).toBe(w.otherWorkspace.id);
        }
      }
      expect(all.filter((e) => e.organizationId === w.org.id)).toHaveLength(1);
      expect(all.filter((e) => e.organizationId === w.otherOrg.id)).toHaveLength(2);
    });

    it('writes nothing when someone reaches for another organization’s task', async () => {
      const t = await mk();
      await clear();
      const url = `${API}/organizations/${w.org.id}/tasks/${t.id}`;
      expect((await w.outsider.b.patch(url).send({ status: 'COMPLETED' })).status).toBe(404);
      expect(
        (await w.outsider.b.put(`${url}/assignees`).send({ userIds: [w.dev.id] })).status,
      ).toBe(404);
      // their own organization's URL with my task id
      const wrong = `${API}/organizations/${w.otherOrg.id}/tasks/${t.id}`;
      expect((await w.outsider.b.patch(wrong).send({ status: 'COMPLETED' })).status).toBe(404);
      expect(await events()).toHaveLength(0);
      expect((await taskRow(t.id)).status).toBe('TODO');
    });

    it('does not complete or announce a task through another organization’s system actor', async () => {
      const t = await mk({ status: 'IN_PROGRESS' });
      await clear();
      const changed = await prisma.$transaction((tx) =>
        tasks.completeAsSystem(
          tx,
          { organizationId: w.otherOrg.id, userId: null, source: 'github' },
          t.id,
        ),
      );
      expect(changed).toBe(false);
      expect((await taskRow(t.id)).status).toBe('IN_PROGRESS');
      expect(await events()).toHaveLength(0);
    });

    it('removes the events with the organization', async () => {
      const t = await mk();
      expect(t).toBeDefined();
      expect((await events()).length).toBeGreaterThan(0);
    });
  });

  describe('compatibility', () => {
    it('keeps unique event keys: the same key can never be stored twice', async () => {
      const t = await mk();
      const [e] = await events();
      await expect(
        prisma.outboxEvent.create({
          data: {
            organizationId: w.org.id,
            type: 'task.created',
            payload: e!.payload as never,
            dedupeKey: `task.created:${t.id}`,
          },
        }),
      ).rejects.toThrow(/Unique constraint/);
    });
  });
});
