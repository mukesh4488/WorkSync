import { TEST_TOKEN_KEY } from './github-test-env';
import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { TokenCrypto } from '../src/github/token-crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConfig } from '../src/queue/queue.config';
import { QueueConnection } from '../src/queue/queue-connection';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

const MERGED = 'github.pull_request.merged';
const SECRET_TITLE = 'Confidential launch plan';

/**
 * Whole chains through the REAL services, with nothing replaced: signed GitHub webhook → pipeline
 * → outbox → real Redis queue → worker → workflow engine → workflow run → task change → outbox →
 * worker → notification → what the person reads through the API. The single-service suites test
 * each step; this one proves the steps are wired to each other.
 */
describe('Cross-service flows (e2e, real Redis queue and worker)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;
  let w: World;
  let project: { id: string; key: string };
  let repo: { id: string; secret: string; githubRepoId: number };

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
    const config = app.get(QueueConfig);
    config.backoffMs = 20;
    config.attempts = 3;
    worker.start();
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await worker.stop();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    await app.close();
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    await resetProjectData(app);
    await prisma.notification.deleteMany();
    await prisma.workflow.deleteMany();
    await prisma.gitHubIntegration.deleteMany();
    await prisma.outboxEvent.deleteMany();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    repo = await mkRepo();
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    await prisma.outboxEvent.deleteMany();
  });

  // ---------------------------------------------------------------- helpers
  async function mkRepo() {
    const crypto = new TokenCrypto(TEST_TOKEN_KEY);
    const integration = await prisma.gitHubIntegration.create({
      data: {
        organizationId: w.org.id,
        connectedById: w.owner.id,
        githubUserId: '1',
        githubLogin: 'octo',
        accessTokenEnc: crypto.encrypt('tok', `github-token:${w.org.id}`),
      },
    });
    const id = randomUUID();
    const secret = randomBytes(32).toString('hex');
    await prisma.gitHubRepository.create({
      data: {
        id,
        organizationId: w.org.id,
        integrationId: integration.id,
        workspaceId: w.workspace.id,
        githubRepoId: '777',
        fullName: 'acme/repo-777',
        webhookSecretEnc: crypto.encrypt(secret, `github-webhook:${w.org.id}:${id}`),
      },
    });
    return { id, secret, githubRepoId: 777 };
  }

  /** A signed "pull request merged" delivery that names the task in its title and branch. */
  function sendMerge(taskKey: string, delivery = randomUUID()) {
    const raw = JSON.stringify({
      action: 'closed',
      number: 12,
      pull_request: {
        number: 12,
        title: `${taskKey} ${SECRET_TITLE}`,
        body: 'private description',
        html_url: 'https://github.com/acme/repo/pull/12',
        state: 'closed',
        merged: true,
        head: { ref: `feature/${taskKey}-x` },
      },
      repository: { id: repo.githubRepoId },
    });
    return request(app.getHttpServer())
      .post(`${API}/webhooks/github/${repo.id}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', delivery)
      .set(
        'X-Hub-Signature-256',
        `sha256=${createHmac('sha256', repo.secret).update(raw).digest('hex')}`,
      )
      .send(raw);
  }

  /** Waits until the whole chain is finished: nothing waiting, and the picture stopped changing. */
  async function settle() {
    let last = '';
    let calm = 0;
    for (let i = 0; i < 250; i++) {
      await dispatcher.dispatchBatch();
      const waiting =
        (await prisma.outboxEvent.count({ where: { status: 'PENDING' } })) +
        (await prisma.workflowExecution.count({
          where: { status: { in: ['QUEUED', 'RUNNING'] } },
        })) +
        (await prisma.gitHubEvent.count({ where: { status: 'RECEIVED' } }));
      const picture = JSON.stringify([
        await prisma.outboxEvent.count(),
        await prisma.notification.count(),
        await prisma.workflowExecution.groupBy({ by: ['status'], _count: true }),
      ]);
      if (waiting === 0 && picture === last) {
        if (++calm >= 4) return;
      } else calm = 0;
      last = picture;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error('the chain did not settle');
  }

  const mkWorkflow = (trigger: string, actions: unknown[]) =>
    prisma.workflow.create({
      data: {
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        name: 'Chain workflow',
        enabled: true,
        triggerType: trigger,
        trigger: { type: trigger },
        conditions: [],
        actions,
        createdById: w.admin.id,
      } as never,
    });
  const notes = async (user: { b: World['owner']['b'] }) =>
    (await user.b.get(`${API}/organizations/${w.org.id}/notifications`)).body.notifications as {
      type: string;
      available: boolean;
    }[];

  // ================================================================== the chains
  it('webhook → workflow assigns the task → the assignee is notified, all through the real services', async () => {
    const wf = await mkWorkflow(MERGED, [{ type: 'task.assign', userId: w.dev.id }]);
    const task = await mkTask(w.pm, w.org.id, project.id);

    const res = await sendMerge(task.key);
    expect(res.status).toBe(202);
    await settle();

    const run = await prisma.workflowExecution.findFirstOrThrow();
    expect(run).toMatchObject({ workflowId: wf.id, status: 'SUCCEEDED', eventType: MERGED });
    expect(
      (await prisma.taskAssignee.findMany({ where: { taskId: task.id } })).map((a) => a.userId),
    ).toEqual([w.dev.id]);

    // the assignee reads it through the API; nobody else gets one
    const mine = await notes(w.dev);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ type: 'TASK_ASSIGNED', available: true });
    expect(await notes(w.viewer)).toHaveLength(0);
    expect(await notes(w.admin)).toHaveLength(0);
    // ids only: the pull request text never reaches a notification
    expect(JSON.stringify(await notes(w.dev))).not.toContain(SECRET_TITLE);
    expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
  });

  it('webhook → a workflow that fails for real → its creator is told once, and nothing else is damaged', async () => {
    // The outsider is not a member of this organization, so the assign step fails permanently.
    const wf = await mkWorkflow(MERGED, [{ type: 'task.assign', userId: w.outsider.id }]);
    const task = await mkTask(w.pm, w.org.id, project.id);

    expect((await sendMerge(task.key)).status).toBe(202);
    await settle();

    expect(await prisma.workflowExecution.findFirstOrThrow()).toMatchObject({
      workflowId: wf.id,
      status: 'FAILED',
    });
    expect(await prisma.taskAssignee.count({ where: { taskId: task.id } })).toBe(0);
    expect(await prisma.gitHubEvent.findFirstOrThrow()).toMatchObject({ status: 'PROCESSED' });
    const told = await notes(w.admin);
    expect(told.filter((n) => n.type === 'WORKFLOW_RUN_FAILED')).toHaveLength(1);
    expect(await prisma.notification.count({ where: { recipientId: w.outsider.id } })).toBe(0); // nothing leaks to another organization's person
    expect(await notes(w.member)).toHaveLength(0);
  });

  it('the same webhook delivered twice runs the whole chain once', async () => {
    await mkWorkflow(MERGED, [{ type: 'task.assign', userId: w.dev.id }]);
    const task = await mkTask(w.pm, w.org.id, project.id);
    const delivery = randomUUID();
    await sendMerge(task.key, delivery);
    await settle();
    expect((await sendMerge(task.key, delivery)).status).toBeLessThan(300);
    await settle();
    expect(await prisma.workflowExecution.count()).toBe(1);
    expect(await notes(w.dev)).toHaveLength(1);
  });

  it('keeps working while Redis is unreachable, and catches up when it is back', async () => {
    await mkWorkflow('task.created', [{ type: 'task.add_comment', text: 'Welcome' }]);
    const queue = app.get(QueueConnection).queue;
    jest.spyOn(queue, 'addBulk').mockRejectedValue(new Error('redis is down'));

    // the user-facing action still works, and the message waits in the database
    const task = await mkTask(w.pm, w.org.id, project.id);
    expect(task.id).toBeDefined();
    await expect(dispatcher.dispatchBatch()).rejects.toThrow('redis is down');
    const waiting = await prisma.outboxEvent.findMany({ where: { status: 'PENDING' } });
    expect(waiting.length).toBeGreaterThan(0);
    expect(await prisma.workflowExecution.count()).toBe(0);

    // Redis is back: nothing was lost, and the workflow runs exactly once
    jest.restoreAllMocks();
    await settle();
    expect(await prisma.outboxEvent.count({ where: { status: 'PENDING' } })).toBe(0);
    expect(await prisma.workflowExecution.count()).toBe(1);
    expect(await prisma.taskComment.count({ where: { taskId: task.id, source: 'WORKFLOW' } })).toBe(
      1,
    );
  });
});
