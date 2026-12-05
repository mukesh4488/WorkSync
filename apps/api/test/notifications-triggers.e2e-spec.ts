import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PermanentActionError } from '../src/workflows/action-registry';
import { WorkflowActionRegistry } from '../src/workflows/action-registry';
import { NotificationEventHandler } from '../src/notifications/notification-event-handler';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConfig } from '../src/queue/queue.config';
import { QueueConnection } from '../src/queue/queue-connection';
import { OrgChangeRelay } from '../src/realtime/org-change-relay';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

/** Notifications for task assignment and failed workflow runs (Phase 11, slice 3), end to end. */
describe('Notification triggers (e2e, real queue and worker)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;
  let config: QueueConfig;
  let registry: WorkflowActionRegistry;
  let relay: OrgChangeRelay;
  let announced: { to: string; id: string }[];
  let w: World;
  let project: { id: string };
  let behaviour: 'ok' | 'permanent' | 'transient';
  let original: ReturnType<WorkflowActionRegistry['get']>;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
    config = app.get(QueueConfig);
    registry = app.get(WorkflowActionRegistry);
    relay = app.get(OrgChangeRelay);
    config.backoffMs = 20;
    await resetDatabase(app);
    w = await buildWorld(app);
    original = registry.get('task.set_priority');
    registry.unregister('task.set_priority');
    registry.register('task.set_priority', async (c) => {
      if (behaviour === 'permanent') throw new PermanentActionError('The target is gone');
      if (behaviour === 'transient') throw new Error('database hiccup');
      return { targetType: 'task', targetId: c.taskId };
    });
    worker.start();
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    registry.unregister('task.set_priority');
    registry.register('task.set_priority', original!);
    await worker.stop();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    await app.close();
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    behaviour = 'ok';
    config.attempts = 3;
    announced = [];
    jest.spyOn(relay, 'publishNotification').mockImplementation(async (to, e) => {
      announced.push({ to, id: e.notificationId });
    });
    await resetProjectData(app);
    await prisma.workflow.deleteMany();
    await prisma.notification.deleteMany();
    await prisma.notificationPreference.deleteMany();
    await prisma.outboxEvent.deleteMany();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    await prisma.outboxEvent.deleteMany();
  });

  const base = (orgId = w.org.id) => `${API}/organizations/${orgId}/notifications`;
  const settle = async (ms = 900) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await dispatcher.dispatchBatch();
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const notes = (type?: string) =>
    prisma.notification.findMany({
      where: type ? { type: type as never } : {},
      orderBy: { id: 'asc' },
    });
  const assign = (taskId: string, userIds: string[], user = w.pm) =>
    user.b
      .put(`${API}/organizations/${w.org.id}/tasks/${taskId}/assignees`)
      .send({ userIds })
      .expect(200);
  const mk = (body: Record<string, unknown> = {}) => mkTask(w.member, w.org.id, project.id, body);

  describe('task assigned', () => {
    it('notifies each newly assigned person, never the person who assigned', async () => {
      const t = await mk();
      await assign(t.id, [w.dev.id, w.member.id, w.pm.id]); // pm assigns themself too
      await settle();
      const rows = await notes('TASK_ASSIGNED');
      expect(rows.map((r) => r.recipientId).sort()).toEqual([w.dev.id, w.member.id].sort());
      expect(rows[0]).toMatchObject({
        organizationId: w.org.id,
        actorId: w.pm.id,
        ref: { taskId: t.id, projectId: project.id },
      });
      expect(announced.map((a) => a.to).sort()).toEqual([w.dev.id, w.member.id].sort());
      expect(announced.map((a) => a.id).sort()).toEqual(rows.map((r) => r.id).sort());
    });

    it('skips self-assignment', async () => {
      const t = await mk();
      await assign(t.id, [w.pm.id]);
      await settle();
      expect(await notes()).toHaveLength(0);
      expect(announced).toHaveLength(0);
    });

    it('notifies people assigned when the task is created', async () => {
      await mk({ assigneeIds: [w.dev.id] });
      await settle();
      const rows = await notes();
      expect(rows.map((r) => r.recipientId)).toEqual([w.dev.id]);
      expect(rows[0]!.actorId).toBe(w.member.id);
    });

    it('notifies only for real changes: same list again, or removing someone, sends nothing', async () => {
      const t = await mk();
      await assign(t.id, [w.dev.id]);
      await settle();
      await assign(t.id, [w.dev.id]); // unchanged
      await assign(t.id, []); // removal
      await settle();
      expect(await notes()).toHaveLength(1);
      await assign(t.id, [w.dev.id]); // a genuinely new assignment later
      await settle();
      expect(await notes()).toHaveLength(2);
    });

    it('creates one notification when the same message is delivered again, even at once', async () => {
      const t = await mk();
      await assign(t.id, [w.dev.id]);
      await settle();
      const msg = await prisma.outboxEvent.findFirstOrThrow({
        where: { type: 'notification.task_assigned' },
      });
      const handler = app.get(NotificationEventHandler);
      const m = {
        id: msg.id,
        organizationId: msg.organizationId,
        type: msg.type,
        payload: msg.payload,
        attempt: 1,
      };
      await Promise.all([1, 2, 3].map(() => handler.taskAssigned(m)));
      const queue = app.get(QueueConnection).queue;
      await Promise.all(
        [1, 2].map((i) =>
          queue.add(msg.type, { outboxId: msg.id }, { jobId: `again-${i}`, attempts: 3 }),
        ),
      );
      await settle(500);
      expect(await notes()).toHaveLength(1);
      expect(announced).toHaveLength(1); // and one live hint, not four
      expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
    });

    it('respects preferences', async () => {
      await w.dev.b
        .put(`${base()}/preferences`)
        .send({ preferences: [{ type: 'TASK_ASSIGNED', inApp: false }] })
        .expect(200);
      const t = await mk();
      await assign(t.id, [w.dev.id, w.member.id]);
      await settle();
      expect((await notes()).map((r) => r.recipientId)).toEqual([w.member.id]);
      expect(announced.map((a) => a.to)).toEqual([w.member.id]);
    });

    it('does not notify someone who left the organization before it was processed', async () => {
      const t = await mk();
      await assign(t.id, [w.dev.id]);
      await prisma.organizationMember.deleteMany({
        where: { organizationId: w.org.id, userId: w.dev.id },
      });
      try {
        await settle();
        expect(await notes()).toHaveLength(0);
        expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
      } finally {
        await prisma.organizationMember.create({
          data: { organizationId: w.org.id, userId: w.dev.id, role: 'DEVELOPER' },
        });
      }
    });

    it('refuses a message that points at another organization’s task', async () => {
      const t = await mk();
      const handler = app.get(NotificationEventHandler);
      await handler.taskAssigned({
        id: randomUUID(),
        organizationId: w.otherOrg.id, // wrong tenant for this task
        type: 'notification.task_assigned',
        payload: { taskId: t.id, projectId: project.id, recipientId: w.outsider.id, actorId: null },
        attempt: 1,
      });
      expect(await notes()).toHaveLength(0);
      await expect(
        handler.taskAssigned({
          id: randomUUID(),
          organizationId: w.org.id,
          type: 'notification.task_assigned',
          payload: { taskId: t.id, projectId: project.id, recipientId: w.dev.id, title: 'x' },
          attempt: 1,
        }),
      ).rejects.toThrow(/not a valid/i);
    });

    it('shows ids only, rechecks access on every read, and hides it when access is gone', async () => {
      const t = await mk({ title: 'Secret roadmap', description: 'private plan' });
      await assign(t.id, [w.dev.id]);
      await settle();
      const res = await w.dev.b.get(base());
      expect(res.body.notifications[0]).toMatchObject({
        available: true,
        type: 'TASK_ASSIGNED',
        ref: { taskId: t.id, projectId: project.id },
      });
      expect(JSON.stringify(res.body)).not.toMatch(/Secret roadmap|private plan/);
      expect((await w.dev.b.get(`${base()}/unread-count`)).body.count).toBe(1);

      // the task is deleted: nothing about it is shown any more, and it is not counted
      expect((await prisma.task.deleteMany({ where: { id: t.id } })).count).toBe(1);
      const after = await w.dev.b.get(base());
      expect(after.body.notifications).toEqual([
        { id: expect.any(String), available: false, createdAt: expect.any(String), readAt: null },
      ]);
      expect((await w.dev.b.get(`${base()}/unread-count`)).body.count).toBe(0);
    });

    it('never shows a task of another organization, even if a reference points at it', async () => {
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      const theirTask = await mkTask(w.outsider, w.otherOrg.id, theirProject.id);
      await prisma.notification.create({
        data: {
          organizationId: w.org.id,
          recipientId: w.dev.id,
          type: 'TASK_ASSIGNED',
          ref: { taskId: theirTask.id, projectId: theirProject.id },
          dedupeKey: randomUUID(),
        },
      });
      expect((await w.dev.b.get(base())).body.notifications).toEqual([
        { id: expect.any(String), available: false, createdAt: expect.any(String), readAt: null },
      ]);
      expect((await w.dev.b.get(`${base()}/unread-count`)).body.count).toBe(0);
    });

    it('is gone from view when membership is revoked, and never visible across organizations', async () => {
      const t = await mk();
      await assign(t.id, [w.dev.id]);
      await settle();
      expect((await w.outsider.b.get(base())).status).toBeGreaterThanOrEqual(403);
      expect((await w.outsider.b.get(base(w.otherOrg.id))).body.notifications).toHaveLength(0);
      await prisma.organizationMember.deleteMany({
        where: { organizationId: w.org.id, userId: w.dev.id },
      });
      try {
        expect((await w.dev.b.get(base())).status).toBeGreaterThanOrEqual(403);
        expect((await w.dev.b.get(`${base()}/unread-count`)).status).toBeGreaterThanOrEqual(403);
      } finally {
        await prisma.organizationMember.create({
          data: { organizationId: w.org.id, userId: w.dev.id, role: 'DEVELOPER' },
        });
      }
    });
  });

  describe('workflow run failed', () => {
    let n = 0;
    const mkWorkflow = (over: Record<string, unknown> = {}) => {
      n += 1;
      return prisma.workflow.create({
        data: {
          organizationId: w.org.id,
          workspaceId: w.workspace.id,
          name: `Workflow ${n}`,
          enabled: true,
          triggerType: 'task.created',
          trigger: { type: 'task.created' },
          conditions: [],
          actions: [{ type: 'task.set_priority', priority: 'HIGH' }],
          createdById: w.admin.id,
          ...over,
        } as never,
      });
    };
    const failed = () => notes('WORKFLOW_RUN_FAILED');

    it('notifies the creator once when a run ends as failed (permanent error)', async () => {
      const wf = await mkWorkflow();
      behaviour = 'permanent';
      await mk();
      await settle(1200);
      const ex = await prisma.workflowExecution.findFirstOrThrow();
      expect(ex.status).toBe('FAILED');
      const rows = await failed();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        recipientId: w.admin.id,
        actorId: null,
        ref: { workflowId: wf.id, executionId: ex.id },
      });
      expect(announced.map((a) => a.to)).toEqual([w.admin.id]);
      // only ids: no error text, no definition
      const list = await w.admin.b.get(base());
      expect(list.body.notifications[0]).toMatchObject({
        available: true,
        type: 'WORKFLOW_RUN_FAILED',
      });
      expect(JSON.stringify(list.body)).not.toMatch(/target is gone|set_priority|Workflow \d/i);
    });

    it('does not notify for retries that go on to succeed, only when the last attempt fails', async () => {
      await mkWorkflow();
      behaviour = 'transient';
      await mk();
      await new Promise((r) => setTimeout(r, 0));
      await dispatcher.dispatchBatch();
      await new Promise((r) => setTimeout(r, 120)); // first attempt fails, a retry is waiting
      expect((await prisma.workflowExecution.findFirstOrThrow()).status).not.toBe('FAILED');
      expect(await failed()).toHaveLength(0);
      behaviour = 'ok'; // the next retry works
      await settle(1000);
      expect((await prisma.workflowExecution.findFirstOrThrow()).status).toBe('SUCCEEDED');
      expect(await failed()).toHaveLength(0);
    });

    it('notifies exactly once after the retries are used up', async () => {
      await mkWorkflow();
      behaviour = 'transient';
      await mk();
      await settle(1800);
      expect((await prisma.workflowExecution.findFirstOrThrow()).status).toBe('FAILED');
      expect(await failed()).toHaveLength(1);
    });

    it('does not notify for succeeded or skipped runs', async () => {
      await mkWorkflow(); // succeeds
      await mkWorkflow({ conditions: [{ type: 'task.priority_in', priorities: ['LOW'] }] }); // skipped
      await mk();
      await settle(1000);
      const statuses = (await prisma.workflowExecution.findMany()).map((e) => e.status).sort();
      expect(statuses).toEqual(['SKIPPED', 'SUCCEEDED']);
      expect(await failed()).toHaveLength(0);
      // nothing is even queued for them
      expect(
        await prisma.outboxEvent.count({ where: { type: 'notification.workflow_failed' } }),
      ).toBe(0);
      // and the handler itself refuses a run that did not fail
      const ok = await prisma.workflowExecution.findFirstOrThrow({
        where: { status: 'SUCCEEDED' },
      });
      await app.get(NotificationEventHandler).workflowFailed({
        id: randomUUID(),
        organizationId: w.org.id,
        type: 'notification.workflow_failed',
        payload: { workflowId: ok.workflowId, executionId: ok.id },
        attempt: 1,
      });
      expect(await failed()).toHaveLength(0);
    });

    it('does not repeat when the run or the notification message is delivered again', async () => {
      await mkWorkflow();
      behaviour = 'permanent';
      await mk();
      await settle(1200);
      const queue = app.get(QueueConnection).queue;
      for (const type of ['workflow.execution.run', 'notification.workflow_failed']) {
        const row = await prisma.outboxEvent.findFirstOrThrow({ where: { type } });
        await Promise.all(
          [1, 2, 3].map((i) =>
            queue.add(type, { outboxId: row.id }, { jobId: `${type}-${i}`, attempts: 3 }),
          ),
        );
      }
      await settle(800);
      expect(await failed()).toHaveLength(1);
      expect(announced).toHaveLength(1);
      expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
    });

    it('notifies again when a manual retry fails again (a new ending)', async () => {
      const wf = await mkWorkflow();
      behaviour = 'permanent';
      await mk();
      await settle(1200);
      const ex = await prisma.workflowExecution.findFirstOrThrow();
      await w.admin.b
        .post(`${API}/organizations/${w.org.id}/workflows/${wf.id}/executions/${ex.id}/retry`)
        .expect(200);
      await settle(1200);
      expect(await failed()).toHaveLength(2);
    });

    it('respects preferences, and skips a creator who can no longer manage workflows', async () => {
      await mkWorkflow();
      await w.admin.b
        .put(`${base()}/preferences`)
        .send({ preferences: [{ type: 'WORKFLOW_RUN_FAILED', inApp: false }] })
        .expect(200);
      behaviour = 'permanent';
      await mk();
      await settle(1200);
      expect(await failed()).toHaveLength(0);

      await prisma.notificationPreference.deleteMany();
      await prisma.workflowExecution.deleteMany();
      await prisma.outboxEvent.deleteMany();
      await prisma.workflow.deleteMany();
      await mkWorkflow({ createdById: w.member.id }); // a plain member created it
      await mk();
      await settle(1200);
      expect(await prisma.workflowExecution.count({ where: { status: 'FAILED' } })).toBe(1);
      expect(await failed()).toHaveLength(0);
    });

    it('rechecks the role on every read: a demoted creator and other members see nothing', async () => {
      await mkWorkflow();
      behaviour = 'permanent';
      await mk();
      await settle(1200);
      expect((await w.admin.b.get(base())).body.notifications[0].available).toBe(true);
      await prisma.organizationMember.updateMany({
        where: { organizationId: w.org.id, userId: w.admin.id },
        data: { role: 'MEMBER' },
      });
      try {
        const res = await w.admin.b.get(base());
        expect(res.body.notifications[0]).toEqual({
          id: expect.any(String),
          available: false,
          createdAt: expect.any(String),
          readAt: null,
        });
        expect((await w.admin.b.get(`${base()}/unread-count`)).body.count).toBe(0);
      } finally {
        await prisma.organizationMember.updateMany({
          where: { organizationId: w.org.id, userId: w.admin.id },
          data: { role: 'ADMIN' },
        });
      }
      expect((await w.member.b.get(base())).body.notifications).toHaveLength(0);
      expect((await w.outsider.b.get(base(w.otherOrg.id))).body.notifications).toHaveLength(0);
    });

    it('refuses a failure message for another organization’s run', async () => {
      const wf = await mkWorkflow();
      behaviour = 'permanent';
      await mk();
      await settle(1200);
      const ex = await prisma.workflowExecution.findFirstOrThrow();
      await prisma.notification.deleteMany();
      await app.get(NotificationEventHandler).workflowFailed({
        id: randomUUID(),
        organizationId: w.otherOrg.id,
        type: 'notification.workflow_failed',
        payload: { workflowId: wf.id, executionId: ex.id },
        attempt: 1,
      });
      expect(await failed()).toHaveLength(0);
    });
  });
});
