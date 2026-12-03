import { FAKE_GITHUB_URL, TEST_TOKEN_KEY } from './github-test-env';
import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { GitHubEventHandler } from '../src/github/github-event-handler';
import { TokenCrypto } from '../src/github/token-crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConfig } from '../src/queue/queue.config';
import { QueueConnection } from '../src/queue/queue-connection';
import { OrgChangeRelay } from '../src/realtime/org-change-relay';
import { TasksService } from '../src/tasks/tasks.service';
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

const crypto = new TokenCrypto(TEST_TOKEN_KEY);
void FAKE_GITHUB_URL;

const until = async (check: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting');
};

// Creating tasks in a test also writes task events; these tests only care about GitHub messages.
const GITHUB_ROWS = { type: 'github.event.received' };

interface Pr {
  action?: string;
  number?: number;
  title?: string;
  branch?: string;
  merged?: boolean;
  state?: 'open' | 'closed';
}

/** Webhook → outbox → queue → worker → tasks, end to end with signed fixtures and real Redis. */
describe('GitHub events become task links and merges (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;
  let config: QueueConfig;
  let relay: OrgChangeRelay;
  let repo: { id: string; secret: string };
  let project: { id: string; key: string };
  let published: Parameters<OrgChangeRelay['publish']>[0][];
  let n = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
    config = app.get(QueueConfig);
    relay = app.get(OrgChangeRelay);
    config.backoffMs = 20;
    config.attempts = 3;
    jest.spyOn(relay, 'publish').mockImplementation(async (e) => {
      published.push(e);
    });
    worker.start();
  });
  afterAll(async () => {
    await worker.stop();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    await app.close();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.gitHubIntegration.deleteMany();
    await prisma.outboxEvent.deleteMany();
    await prisma.sprint.deleteMany();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    published = [];
    config.attempts = 3;
    n = 0;
    repo = await mkRepo(w.workspace.id, w.org.id, 555);
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
  });

  // ------------------------------------------------------------------ helpers

  async function mkRepo(workspaceId: string, orgId: string, githubRepoId: number) {
    const integration =
      (await prisma.gitHubIntegration.findUnique({ where: { organizationId: orgId } })) ??
      (await prisma.gitHubIntegration.create({
        data: {
          organizationId: orgId,
          connectedById: orgId === w.org.id ? w.owner.id : w.outsider.id,
          githubUserId: '1',
          githubLogin: 'octo',
          accessTokenEnc: crypto.encrypt('tok', `github-token:${orgId}`),
        },
      }));
    const id = randomUUID();
    const secret = randomBytes(32).toString('hex');
    await prisma.gitHubRepository.create({
      data: {
        id,
        organizationId: orgId,
        integrationId: integration.id,
        workspaceId,
        githubRepoId: String(githubRepoId),
        fullName: `acme/repo-${githubRepoId}`,
        webhookSecretEnc: crypto.encrypt(secret, `github-webhook:${orgId}:${id}`),
      },
    });
    return { id, secret, githubRepoId };
  }

  const payload = (pr: Pr, githubRepoId = 555) => ({
    action: pr.action ?? 'opened',
    number: pr.number ?? 42,
    pull_request: {
      number: pr.number ?? 42,
      title: pr.title ?? 'Work',
      html_url: `https://github.com/acme/repo/pull/${pr.number ?? 42}`,
      state: pr.state ?? 'open',
      merged: pr.merged ?? false,
      head: { ref: pr.branch ?? 'main' },
    },
    repository: { id: githubRepoId },
  });

  /** Sends one signed delivery; returns the response. */
  function send(
    pr: Pr,
    opts: { delivery?: string; repository?: typeof repo & { githubRepoId?: number } } = {},
  ) {
    const r = opts.repository ?? repo;
    const raw = JSON.stringify(payload(pr, (r as { githubRepoId?: number }).githubRepoId ?? 555));
    return request(app.getHttpServer())
      .post(`${API}/webhooks/github/${r.id}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', opts.delivery ?? randomUUID())
      .set(
        'X-Hub-Signature-256',
        `sha256=${createHmac('sha256', r.secret).update(raw).digest('hex')}`,
      )
      .send(raw);
  }

  /** Delivers, hands over to the queue and waits until the worker has dealt with every event. */
  async function deliver(pr: Pr, opts: Parameters<typeof send>[1] = {}) {
    const res = await send(pr, opts);
    expect([200, 202]).toContain(res.status);
    await settle();
    return res;
  }
  async function settle() {
    await dispatcher.dispatchBatch();
    await until(
      async () => (await prisma.gitHubEvent.count({ where: { status: 'RECEIVED' } })) === 0,
    );
  }

  const enable = (on = true, id = project.id) =>
    w.pm.b
      .patch(`${API}/organizations/${w.org.id}/projects/${id}`)
      .send({ githubMergeCompletes: on });
  const mk = (body: Record<string, unknown> = {}) => mkTask(w.pm, w.org.id, project.id, body);
  const detail = async (id: string) =>
    (await w.pm.b.get(`${API}/organizations/${w.org.id}/tasks/${id}`).expect(200)).body.task;
  const historyRows = (taskId: string) =>
    prisma.taskHistory.findMany({
      where: { taskId, field: 'status' },
      orderBy: { createdAt: 'asc' },
    });
  const merge = (key: string, over: Pr = {}) =>
    deliver({ action: 'closed', merged: true, state: 'closed', title: `${key} done`, ...over });

  // ------------------------------------------------------------------ linking

  describe('linking pull requests to tasks', () => {
    it('links a pull request whose title mentions the task', async () => {
      const t = await mk();
      await deliver({ title: `${t.key}: add login`, number: 7 });
      const d = await detail(t.id);
      expect(d.githubLinks).toEqual([
        expect.objectContaining({
          kind: 'PULL_REQUEST',
          repository: 'acme/repo-555',
          externalId: '7',
          title: `${t.key}: add login`,
          prState: 'OPEN',
          url: 'https://github.com/acme/repo/pull/7',
        }),
      ]);
      expect(d.status).toBe('TODO'); // linking alone never changes the task
      expect(await historyRows(t.id)).toHaveLength(0);
    });

    it('also reads the branch name, in any letter case', async () => {
      const t = await mk();
      await deliver({ title: 'Add login', branch: `feature/${t.key.toLowerCase()}-login` });
      expect((await detail(t.id)).githubLinks).toHaveLength(1);
    });

    it('links several tasks named in one pull request', async () => {
      const a = await mk();
      const b = await mk();
      await deliver({ title: `${a.key} and ${b.key}` });
      expect((await detail(a.id)).githubLinks).toHaveLength(1);
      expect((await detail(b.id)).githubLinks).toHaveLength(1);
    });

    it('updates the same link when the pull request changes, never duplicating it', async () => {
      const t = await mk();
      await deliver({ title: `${t.key} first` });
      await deliver({ action: 'edited', title: `${t.key} second` });
      const links = (await detail(t.id)).githubLinks;
      expect(links).toHaveLength(1);
      expect(links[0].title).toBe(`${t.key} second`);
    });

    it('ignores an unknown key, an unknown number, and text that is not a key', async () => {
      await deliver({ title: 'NOPE-1 and WS-99999 and v1-2-3 and 12-34' });
      expect(await prisma.taskGitHubLink.count()).toBe(0);
      expect((await prisma.gitHubEvent.findFirstOrThrow()).status).toBe('PROCESSED');
    });

    it('does not read the description (only the title and branch are kept)', async () => {
      const t = await mk();
      const body = payload({ title: 'Nothing here' });
      (body.pull_request as Record<string, unknown>).body = `Fixes ${t.key}`;
      const raw = JSON.stringify(body);
      await request(app.getHttpServer())
        .post(`${API}/webhooks/github/${repo.id}`)
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'pull_request')
        .set('X-GitHub-Delivery', randomUUID())
        .set(
          'X-Hub-Signature-256',
          `sha256=${createHmac('sha256', repo.secret).update(raw).digest('hex')}`,
        )
        .send(raw)
        .expect(202);
      await settle();
      expect(await prisma.taskGitHubLink.count()).toBe(0);
    });

    it('reads at most ten task keys from one pull request', async () => {
      const tasks = [];
      for (let i = 0; i < 12; i++) tasks.push(await mk());
      await deliver({ title: tasks.map((t) => t.key).join(' ') });
      expect(await prisma.taskGitHubLink.count()).toBe(10);
    });

    it('records "linked" and "merged" in the project activity as a system change', async () => {
      const t = await mk();
      await deliver({ title: t.key });
      await merge(t.key);
      const rows = await prisma.activity.findMany({
        where: { entityId: t.id, type: { in: ['task.pr_linked', 'task.pr_merged'] } },
        orderBy: { createdAt: 'asc' },
      });
      expect(rows.map((r) => r.type)).toEqual(['task.pr_linked', 'task.pr_merged']);
      expect(rows.every((r) => r.actorId === null)).toBe(true);
      expect(rows[1]!.metadata).toMatchObject({ source: 'github', pullRequest: 42, key: t.key });
    });

    it('tells people watching the organization (ids only, no actor)', async () => {
      const t = await mk();
      await deliver({ title: t.key });
      expect(published).toEqual([
        { organizationId: w.org.id, projectId: project.id, taskId: t.id, actorId: null },
      ]);
    });
  });

  // -------------------------------------------------------------- isolation

  describe('workspace and organization isolation', () => {
    it('never links a task of a project in a DIFFERENT workspace', async () => {
      const ws2 = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Other', slug: 'other-ws' },
      });
      const other = await mkProject(w.pm, w.org.id, ws2.id, 'Beta');
      const t = await mkTask(w.pm, w.org.id, other.id);
      await enable(true, other.id);
      await deliver({ title: t.key });
      await merge(t.key);
      expect(await prisma.taskGitHubLink.count()).toBe(0);
      expect((await detail(t.id)).status).toBe('TODO');
      // handled normally (nothing to link), not failed by the database backstop
      expect(await prisma.gitHubEvent.count({ where: { status: 'PROCESSED' } })).toBe(2);
    });

    it('never touches another organization, even with the same key', async () => {
      const foreign = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Alpha');
      const t = await mkTask(w.outsider, w.otherOrg.id, foreign.id);
      await prisma.project.update({
        where: { id: foreign.id },
        data: { githubMergeCompletes: true },
      });
      await deliver({ title: `${t.key} ${foreign.key}-1` });
      await merge(t.key);
      expect(await prisma.taskGitHubLink.count()).toBe(0);
      expect((await prisma.task.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('TODO');
      expect(await prisma.gitHubEvent.count({ where: { status: 'PROCESSED' } })).toBe(2);
    });

    it('shows links only to people of the same organization', async () => {
      const t = await mk();
      await deliver({ title: t.key });
      await w.outsider.b.get(`${API}/organizations/${w.org.id}/tasks/${t.id}`).expect(404);
    });

    it('ignores an event whose repository was removed before the worker got to it', async () => {
      const t = await mk();
      await send({ title: t.key }).expect(202);
      await prisma.gitHubRepository.update({ where: { id: repo.id }, data: { isActive: false } });
      await settle();
      expect(await prisma.taskGitHubLink.count()).toBe(0);
      expect((await prisma.gitHubEvent.findFirstOrThrow()).status).toBe('IGNORED');
    });
  });

  // ------------------------------------------------------------ merge to done

  describe('merge completes the task (opt-in per project)', () => {
    it('is OFF by default: a merge records the link but does not move the task', async () => {
      const t = await mk({ status: 'IN_PROGRESS' });
      await merge(t.key);
      const d = await detail(t.id);
      expect(d.status).toBe('IN_PROGRESS');
      expect(d.githubLinks[0].prState).toBe('MERGED');
      expect(await historyRows(t.id)).toHaveLength(0);
    });

    it('can be switched on by a project manager', async () => {
      const res = await enable().expect(200);
      expect(res.body.project.githubMergeCompletes).toBe(true);
      await w.viewer.b
        .patch(`${API}/organizations/${w.org.id}/projects/${project.id}`)
        .send({ githubMergeCompletes: false })
        .expect(403);
    });

    it('completes the task through the normal rules when switched on', async () => {
      await enable();
      const a = await mk({ status: 'COMPLETED' }); // already something in the Done column
      const t = await mk({ status: 'IN_PROGRESS' });
      await merge(t.key);
      const row = await prisma.task.findUniqueOrThrow({ where: { id: t.id } });
      expect(row.status).toBe('COMPLETED');
      expect(row.completedAt).not.toBeNull();
      const above = await prisma.task.findUniqueOrThrow({ where: { id: a.id } });
      expect(row.position).toBeGreaterThan(above.position); // bottom of the Done column
    });

    it('writes task history and activity as the system', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      await merge(t.key);
      const [h] = await historyRows(t.id);
      expect(h).toMatchObject({ actorId: null, oldValue: 'IN_PROGRESS', newValue: 'COMPLETED' });
      const act = await prisma.activity.findFirstOrThrow({
        where: { entityId: t.id, type: 'task.completed' },
      });
      expect(act.actorId).toBeNull();
      expect(act.metadata).toMatchObject({
        from: 'IN_PROGRESS',
        to: 'COMPLETED',
        source: 'github',
      });
      const shown = await w.pm.b
        .get(`${API}/organizations/${w.org.id}/tasks/${t.id}/history`)
        .expect(200);
      expect(
        shown.body.history.find((x: { field: string }) => x.field === 'status').actor,
      ).toBeNull();
    });

    it('only acts on a merge, not on a close without merging', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      await deliver({ action: 'closed', state: 'closed', merged: false, title: t.key });
      expect((await detail(t.id)).status).toBe('IN_PROGRESS');
      expect((await detail(t.id)).githubLinks[0].prState).toBe('CLOSED');
      await deliver({ action: 'reopened', title: t.key });
      expect((await detail(t.id)).githubLinks[0].prState).toBe('OPEN');
      await merge(t.key);
      expect((await detail(t.id)).status).toBe('COMPLETED');
    });

    it('does not complete when the pull request merely mentions a merged state in another action', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      await deliver({ action: 'edited', state: 'closed', merged: true, title: t.key }); // not the merge event
      expect((await detail(t.id)).status).toBe('IN_PROGRESS');
    });

    it('leaves finished and cancelled tasks alone', async () => {
      await enable();
      const done = await mk({ status: 'COMPLETED' });
      const cancelled = await mk({ status: 'CANCELLED' });
      await merge(`${done.key} ${cancelled.key}`);
      expect(await historyRows(done.id)).toHaveLength(0);
      expect(await historyRows(cancelled.id)).toHaveLength(0);
      expect((await detail(cancelled.id)).status).toBe('CANCELLED');
      expect((await detail(done.id)).githubLinks[0].prState).toBe('MERGED');
    });

    it('does not change a task in an archived project, but still records the link', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } });
      await merge(t.key);
      expect((await prisma.task.findUniqueOrThrow({ where: { id: t.id } })).status).toBe(
        'IN_PROGRESS',
      );
      expect(await prisma.taskGitHubLink.count()).toBe(1);
    });

    it('only completes tasks of projects that enabled it', async () => {
      const second = await mkProject(w.pm, w.org.id, w.workspace.id, 'Gamma');
      await enable(true, second.id);
      const off = await mk({ status: 'IN_PROGRESS' });
      const on = await mkTask(w.pm, w.org.id, second.id, { status: 'IN_PROGRESS' });
      await merge(`${off.key} ${on.key}`);
      expect((await detail(off.id)).status).toBe('IN_PROGRESS');
      expect((await detail(on.id)).status).toBe('COMPLETED');
    });
  });

  // ------------------------------------------------------------- idempotency

  describe('never acts twice on the same merge', () => {
    it('ignores a repeated delivery', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      const delivery = randomUUID();
      const closed = { action: 'closed', merged: true, state: 'closed', title: t.key } as const;
      await deliver(closed, { delivery });
      await deliver(
        { action: 'closed', merged: true, state: 'closed', title: t.key },
        { delivery },
      );
      expect(await historyRows(t.id)).toHaveLength(1);
      expect(await prisma.gitHubEvent.count()).toBe(1);
    });

    it('ignores the same merge arriving again under a NEW delivery id', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      await merge(t.key);
      await merge(t.key);
      await merge(t.key);
      expect(await historyRows(t.id)).toHaveLength(1);
      expect(
        await prisma.activity.count({ where: { entityId: t.id, type: 'task.pr_merged' } }),
      ).toBe(1);
    });

    it('does not complete a task again after a person reopened it', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      await merge(t.key);
      await w.pm.b
        .patch(`${API}/organizations/${w.org.id}/tasks/${t.id}`)
        .send({ status: 'IN_PROGRESS' })
        .expect(200);
      await merge(t.key); // GitHub resends / a duplicate event
      expect((await detail(t.id)).status).toBe('IN_PROGRESS');
    });

    it('does not let a late "opened" event un-merge the pull request', async () => {
      const t = await mk();
      await merge(t.key);
      await deliver({ action: 'opened', title: t.key });
      await deliver({ action: 'synchronize', title: t.key });
      expect((await detail(t.id)).githubLinks[0].prState).toBe('MERGED');
    });

    it('does not complete a task when the setting is turned on AFTER the merge', async () => {
      const t = await mk({ status: 'IN_PROGRESS' });
      await merge(t.key); // setting was off
      await enable();
      await merge(t.key); // a resend
      expect((await detail(t.id)).status).toBe('IN_PROGRESS');
    });

    it('does not complete a task when a merged pull request is edited to mention it later', async () => {
      await enable();
      const other = await mk({ status: 'IN_PROGRESS' });
      const t = await mk({ status: 'IN_PROGRESS' });
      await merge(other.key);
      await deliver({
        action: 'edited',
        state: 'closed',
        merged: true,
        title: `${other.key} ${t.key}`,
      });
      expect((await detail(t.id)).status).toBe('IN_PROGRESS');
    });

    it('does nothing for an event that is already finished', async () => {
      const t = await mk();
      await send({ title: t.key }).expect(202);
      await prisma.gitHubEvent.updateMany({ data: { status: 'PROCESSED' } });
      const out = await prisma.outboxEvent.findFirstOrThrow({ where: GITHUB_ROWS });
      await app.get(GitHubEventHandler).handle({
        id: out.id,
        organizationId: out.organizationId,
        type: out.type,
        payload: out.payload,
        attempt: 1,
      });
      expect(await prisma.taskGitHubLink.count()).toBe(0);
      expect(published).toHaveLength(0);
    });

    it('survives the same outbox message being processed twice, even at once', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      await send({ action: 'closed', merged: true, state: 'closed', title: t.key }).expect(202);
      const out = await prisma.outboxEvent.findFirstOrThrow({ where: GITHUB_ROWS });
      const handler = app.get(GitHubEventHandler);
      const message = {
        id: out.id,
        organizationId: out.organizationId,
        type: out.type,
        payload: out.payload,
        attempt: 1,
      };
      await Promise.all([
        handler.handle(message),
        handler.handle(message),
        handler.handle(message),
      ]);
      expect(await historyRows(t.id)).toHaveLength(1);
      expect((await prisma.gitHubEvent.findFirstOrThrow()).status).toBe('PROCESSED');
    });

    it('survives two DIFFERENT events merging the same pull request at the same time', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      await send({ action: 'closed', merged: true, state: 'closed', title: t.key }).expect(202);
      await send({ action: 'closed', merged: true, state: 'closed', title: t.key }).expect(202);
      const handler = app.get(GitHubEventHandler);
      const outs = await prisma.outboxEvent.findMany({ where: GITHUB_ROWS });
      await Promise.all(
        outs.map((o) =>
          handler.handle({
            id: o.id,
            organizationId: o.organizationId,
            type: o.type,
            payload: o.payload,
            attempt: 1,
          }),
        ),
      );
      expect(await historyRows(t.id)).toHaveLength(1);
      expect((await detail(t.id)).status).toBe('COMPLETED');
    });
  });

  // ------------------------------------------------------------------ sprints

  describe('sprints stay consistent', () => {
    it('counts a merge-completed task in sprint stats and the frozen report', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS', estimate: 5 });
      const keep = await mk({ status: 'TODO', estimate: 3 });
      const base = `${API}/organizations/${w.org.id}`;
      const sprint = (
        await w.pm.b
          .post(`${base}/sprints`)
          .send({
            workspaceId: w.workspace.id,
            name: 'S1',
            startDate: isoDay(-2),
            endDate: isoDay(4),
          })
          .expect(201)
      ).body.sprint.id as string;
      await w.pm.b
        .post(`${base}/sprints/${sprint}/tasks`)
        .send({ taskIds: [t.id, keep.id] })
        .expect(200);
      await w.pm.b.post(`${base}/sprints/${sprint}/start`).expect(200);
      const before = (await w.pm.b.get(`${base}/sprints/${sprint}/stats`).expect(200)).body.stats;
      expect(before).toMatchObject({ completed: 0, remaining: 2 });

      await merge(t.key);

      const after = (await w.pm.b.get(`${base}/sprints/${sprint}/stats`).expect(200)).body.stats;
      expect(after).toMatchObject({ completed: 1, remaining: 1, total: 2 });
      expect(after.points).toMatchObject({ completed: 5, remaining: 3 });
      const today = after.burndown.find((p: { date: string }) => p.date === isoDay(0));
      expect(today.remaining).toBe(3); // burndown reads the same status history

      await w.pm.b
        .post(`${base}/sprints/${sprint}/complete`)
        .send({ carryOverTo: null })
        .expect(200);
      const report = (await w.pm.b.get(`${base}/sprints/${sprint}/report`).expect(200)).body.report;
      expect(report.totals.completed).toBe(1);
      const entry = report.tasks.find(
        (x: { taskId?: string; id?: string }) => (x.taskId ?? x.id) === t.id,
      );
      expect(entry.outcome).toBe('DONE');
    });
  });

  // ------------------------------------------------------------------ failure

  describe('failure handling', () => {
    it('keeps the event retryable, then marks it FAILED after the last attempt, with nothing half done', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      const tasks = app.get(TasksService);
      const spy = jest
        .spyOn(tasks, 'completeAsSystem')
        .mockRejectedValue(new Error('database exploded'));
      try {
        await send({ action: 'closed', merged: true, state: 'closed', title: t.key }).expect(202);
        await dispatcher.dispatchBatch();
        await until(
          async () =>
            (await prisma.outboxEvent.findFirstOrThrow({ where: GITHUB_ROWS })).status === 'FAILED',
        );
      } finally {
        spy.mockRestore();
      }
      const event = await prisma.gitHubEvent.findFirstOrThrow();
      expect(event).toMatchObject({ status: 'FAILED', error: 'database exploded' });
      expect(await prisma.taskGitHubLink.count()).toBe(0); // the link rolled back with the failed completion
      expect((await detail(t.id)).status).toBe('IN_PROGRESS');
    });

    it('succeeds on a later attempt after a temporary failure', async () => {
      await enable();
      const t = await mk({ status: 'IN_PROGRESS' });
      const tasks = app.get(TasksService);
      const original = tasks.completeAsSystem.bind(tasks);
      let calls = 0;
      const spy = jest.spyOn(tasks, 'completeAsSystem').mockImplementation((...args) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error('temporary'));
        return original(...args);
      });
      try {
        await send({ action: 'closed', merged: true, state: 'closed', title: t.key }).expect(202);
        await dispatcher.dispatchBatch();
        await until(
          async () => (await prisma.gitHubEvent.findFirstOrThrow()).status === 'PROCESSED',
        );
      } finally {
        spy.mockRestore();
      }
      expect(calls).toBe(2);
      expect((await detail(t.id)).status).toBe('COMPLETED');
      expect(await historyRows(t.id)).toHaveLength(1);
    });
  });

  it('keeps counting events per pull request number across repositories separately', async () => {
    const second = await mkRepo(w.workspace.id, w.org.id, 777);
    const t = await mk();
    await deliver({ title: t.key, number: 5 });
    await deliver({ title: t.key, number: 5 }, { repository: second });
    expect(await prisma.taskGitHubLink.count({ where: { taskId: t.id } })).toBe(2);
    void n;
  });
});
