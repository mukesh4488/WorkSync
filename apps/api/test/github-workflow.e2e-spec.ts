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

const crypto = new TokenCrypto(TEST_TOKEN_KEY);
const MERGED = 'github.pull_request.merged';
const SECRET_TITLE = 'Confidential launch plan';
const DESCRIPTION = 'private description with sk_live_123456';

interface Pr {
  action?: string;
  number?: number;
  title?: string;
  branch?: string;
  merged?: boolean;
  state?: 'open' | 'closed';
}
type Repo = { id: string; secret: string; githubRepoId: number };

/**
 * GitHub "pull request merged" starts workflows (Phase 10, slice 8): signed webhook → Phase 9
 * pipeline → merge event in the outbox → workflow engine → queued run → worker → real actions.
 */
describe('GitHub pull request merged triggers workflows (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;
  let config: QueueConfig;
  let repo: Repo;
  let project: { id: string; key: string };
  let n = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
    config = app.get(QueueConfig);
    config.backoffMs = 20;
    config.attempts = 3;
    worker.start();
  });
  afterAll(async () => {
    await worker.stop();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    await app.close();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.workflow.deleteMany();
    await prisma.gitHubIntegration.deleteMany();
    await prisma.workspace.deleteMany({ where: { slug: { startsWith: 'extra-' } } });
    await prisma.outboxEvent.deleteMany();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    config.attempts = 3;
    n = 0;
    repo = await mkRepo(w.workspace.id, w.org.id, 555);
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    await prisma.outboxEvent.deleteMany();
  });

  // ---------------------------------------------------------------- helpers
  async function mkRepo(workspaceId: string, orgId: string, githubRepoId: number): Promise<Repo> {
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

  const body = (pr: Pr, githubRepoId: number) => ({
    action: pr.action ?? 'closed',
    number: pr.number ?? 42,
    pull_request: {
      number: pr.number ?? 42,
      title: pr.title ?? 'Work',
      body: DESCRIPTION,
      html_url: `https://github.com/acme/repo/pull/${pr.number ?? 42}`,
      state: pr.state ?? 'closed',
      merged: pr.merged ?? true,
      head: { ref: pr.branch ?? 'main' },
    },
    repository: { id: githubRepoId },
  });

  function send(
    pr: Pr,
    opts: { delivery?: string; repo?: Repo; event?: string; secret?: string } = {},
  ) {
    const r = opts.repo ?? repo;
    const raw = JSON.stringify(body(pr, r.githubRepoId));
    return request(app.getHttpServer())
      .post(`${API}/webhooks/github/${r.id}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', opts.event ?? 'pull_request')
      .set('X-GitHub-Delivery', opts.delivery ?? randomUUID())
      .set(
        'X-Hub-Signature-256',
        `sha256=${createHmac('sha256', opts.secret ?? r.secret)
          .update(raw)
          .digest('hex')}`,
      )
      .send(raw);
  }

  /** Hands everything over and waits until the whole chain has finished. */
  async function settle() {
    // Done = nothing waiting anywhere, and the picture stayed the same for several rounds.
    let last = '';
    let calm = 0;
    for (let i = 0; i < 200; i++) {
      await dispatcher.dispatchBatch();
      const pending = await prisma.outboxEvent.count({ where: { status: 'PENDING' } });
      const running = await prisma.workflowExecution.count({
        where: { status: { in: ['QUEUED', 'RUNNING'] } },
      });
      const received = await prisma.gitHubEvent.count({ where: { status: 'RECEIVED' } });
      const picture = JSON.stringify([
        await prisma.outboxEvent.count(),
        await prisma.workflowExecution.groupBy({ by: ['status', 'nextStep'], _count: true }),
        await prisma.gitHubEvent.count({ where: { status: { not: 'RECEIVED' } } }),
      ]);
      if (pending + running + received === 0 && picture === last) {
        if (++calm >= 4) return;
      } else {
        calm = 0;
      }
      last = picture;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error('did not settle');
  }
  async function merge(task: { key: string }, over: Pr & Parameters<typeof send>[1] = {}) {
    const { delivery, repo: r, event, secret, ...pr } = over;
    const res = await send(
      { title: `${task.key} ${SECRET_TITLE}`, branch: `feature/${task.key}-x`, ...pr },
      { delivery, repo: r, event, secret },
    );
    expect([200, 202, 401]).toContain(res.status);
    await settle();
    return res;
  }

  const mkWorkflow = (over: Record<string, unknown> = {}) => {
    n += 1;
    return prisma.workflow.create({
      data: {
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        name: `PR workflow ${n}`,
        enabled: true,
        triggerType: MERGED,
        trigger: { type: MERGED },
        conditions: [],
        actions: [
          { type: 'task.add_comment', text: 'Merged!' },
          { type: 'task.set_priority', priority: 'HIGH' },
        ],
        createdById: w.admin.id,
        ...over,
      } as never,
    });
  };
  const execs = () => prisma.workflowExecution.findMany({ orderBy: { id: 'asc' } });
  const mergeEvents = () => prisma.outboxEvent.findMany({ where: { type: MERGED } });
  const taskRow = (id: string) => prisma.task.findUniqueOrThrow({ where: { id } });
  const comments = (id: string) => prisma.taskComment.findMany({ where: { taskId: id } });
  const mk = () => mkTask(w.pm, w.org.id, project.id);
  const orgUrl = (p: string) => `${API}/organizations/${w.org.id}${p}`;

  // ============================================================ the trigger
  describe('a merged pull request', () => {
    it('runs the matching workflow on the linked task, as the workflow, from webhook to action', async () => {
      const wf = await mkWorkflow();
      const t = await mk();
      const res = await merge(t, { number: 7 });
      expect(res.status).toBe(202);

      const [ex, ...rest] = await execs();
      expect(rest).toHaveLength(0);
      expect(ex).toMatchObject({
        workflowId: wf.id,
        organizationId: w.org.id,
        status: 'SUCCEEDED',
        eventType: MERGED,
        depth: 0,
        nextStep: 2,
      });
      expect(await taskRow(t.id)).toMatchObject({ priority: 'HIGH' });
      const [c] = await comments(t.id);
      expect(c).toMatchObject({
        authorId: null,
        source: 'WORKFLOW',
        workflowId: wf.id,
        workflowExecutionId: ex!.id,
        body: 'Merged!',
      });
      const history = await prisma.taskHistory.findMany({
        where: { taskId: t.id, field: 'priority' },
      });
      expect(history).toEqual([
        expect.objectContaining({ actorId: null, workflowId: wf.id, workflowExecutionId: ex!.id }),
      ]);
      expect(await prisma.gitHubEvent.findFirstOrThrow()).toMatchObject({ status: 'PROCESSED' });
      expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
    });

    it('carries only ids and the pull request number: no title, text, branch, address or secret', async () => {
      await mkWorkflow();
      const t = await mk();
      await merge(t, { number: 7 });
      const [event] = await mergeEvents();
      expect(event!.payload).toEqual({
        version: 1,
        event: MERGED,
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        projectId: project.id,
        taskId: t.id,
        repositoryId: repo.id,
        pullRequestNumber: 7,
        actor: { kind: 'system', source: 'github' },
        chain: { depth: 0, ancestorWorkflowIds: [] },
      });
      const everything = JSON.stringify([
        await prisma.outboxEvent.findMany(),
        await prisma.workflowExecution.findMany(),
        await prisma.workflowExecutionLog.findMany(),
        await prisma.activity.findMany(),
      ]);
      for (const secret of [
        SECRET_TITLE,
        DESCRIPTION,
        'sk_live',
        repo.secret,
        'github.com/acme/repo/pull',
        `feature/${t.key}`,
      ]) {
        expect(everything).not.toContain(secret);
      }
    });

    it('starts one run per linked task, each about its own task', async () => {
      await mkWorkflow();
      const a = await mk();
      const b = await mk();
      await merge(a, { title: `${a.key} and ${b.key}`, branch: 'main' });
      const rows = await execs();
      expect(rows.map((r) => (r.context as { taskId: string }).taskId).sort()).toEqual(
        [a.id, b.id].sort(),
      );
      expect(rows.every((r) => r.status === 'SUCCEEDED')).toBe(true);
      expect(await comments(a.id)).toHaveLength(1);
      expect(await comments(b.id)).toHaveLength(1);
    });

    it('honours the repository option, the project scope and conditions', async () => {
      const other = await mkRepo(w.workspace.id, w.org.id, 556);
      const otherProject = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      const mine = await mkWorkflow({ trigger: { type: MERGED, repositoryId: repo.id } });
      await mkWorkflow({ trigger: { type: MERGED, repositoryId: other.id } });
      await mkWorkflow({ projectId: otherProject.id });
      await mkWorkflow({ conditions: [{ type: 'task.priority_in', priorities: ['CRITICAL'] }] });
      const t = await mk();
      await merge(t);
      const rows = await execs();
      expect(rows.filter((r) => r.status === 'SUCCEEDED').map((r) => r.workflowId)).toEqual([
        mine.id,
      ]);
    });

    it('can be started from a workflow in a chain, which stops at the repeat and depth rules', async () => {
      const first = await mkWorkflow({
        name: 'First',
        actions: [{ type: 'task.set_status', status: 'IN_REVIEW' }],
      });
      const second = await mkWorkflow({
        name: 'Second',
        triggerType: 'task.status_changed',
        trigger: { type: 'task.status_changed', to: 'IN_REVIEW' },
        actions: [
          { type: 'task.set_priority', priority: 'CRITICAL' },
          { type: 'task.set_status', status: 'TODO' },
        ],
      });
      const t = await mk();
      await merge(t);
      const rows = await execs();
      const byWf = (id: string) => rows.filter((r) => r.workflowId === id);
      expect(byWf(first.id)).toHaveLength(1);
      expect(byWf(second.id)).toHaveLength(1);
      expect(byWf(second.id)[0]).toMatchObject({
        depth: 1,
        ancestorWorkflowIds: [first.id],
        status: 'SUCCEEDED',
      });
      expect(await taskRow(t.id)).toMatchObject({ priority: 'CRITICAL', status: 'TODO' });
      // the status change made by "second" is one level deeper, and nothing loops back to "first"
      expect(await prisma.workflowExecution.count()).toBe(2);
    });
  });

  // ================================================== things that must not run
  describe('what does not start a workflow', () => {
    it('an unmerged pull request, in every state', async () => {
      await mkWorkflow();
      const t = await mk();
      await merge(t, { action: 'opened', state: 'open', merged: false, number: 1 });
      await merge(t, { action: 'synchronize', state: 'open', merged: false, number: 1 });
      await merge(t, { action: 'edited', state: 'open', merged: false, number: 1 });
      await merge(t, { action: 'closed', state: 'closed', merged: false, number: 1 }); // closed without merging
      await merge(t, { action: 'reopened', state: 'open', merged: false, number: 1 });
      expect(await execs()).toHaveLength(0);
      expect(await mergeEvents()).toHaveLength(0);
      expect(await comments(t.id)).toHaveLength(0);
      expect((await prisma.taskGitHubLink.findFirstOrThrow()).prState).not.toBe('MERGED');
    });

    it('other GitHub events, and a ping', async () => {
      await mkWorkflow();
      const t = await mk();
      for (const event of ['push', 'issues', 'pull_request_review', 'ping']) {
        await merge(t, { event });
      }
      expect(await execs()).toHaveLength(0);
      expect(await mergeEvents()).toHaveLength(0);
    });

    it('a merged pull request that names no task of this workspace', async () => {
      await mkWorkflow();
      const ws2 = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Extra', slug: 'extra-1' },
      });
      const elsewhere = await mkProject(w.pm, w.org.id, ws2.id, 'Beta');
      const foreign = await mkTask(w.pm, w.org.id, elsewhere.id);
      await merge({ key: 'NOPE-1' }, {});
      await merge(foreign, {}); // its project belongs to another workspace than this repository
      expect(await execs()).toHaveLength(0);
      expect(await mergeEvents()).toHaveLength(0);
    });

    it('a bad signature, an unknown repository or a payload for another repository', async () => {
      await mkWorkflow();
      const t = await mk();
      expect((await merge(t, { secret: 'wrong' })).status).toBe(401);
      expect((await send({ title: t.key }, { repo: { ...repo, id: randomUUID() } })).status).toBe(
        404,
      );
      const other = await mkRepo(w.workspace.id, w.org.id, 600);
      const mismatched = { ...other, githubRepoId: 555 }; // signed with its own secret, but about repository 555
      expect((await send({ title: t.key }, { repo: mismatched })).status).toBe(400);
      expect(await prisma.gitHubEvent.count()).toBe(0);
      expect(await execs()).toHaveLength(0);
      expect(await mergeEvents()).toHaveLength(0);
    });

    it('another workspace, another project, another organization', async () => {
      const ws2 = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Extra', slug: 'extra-2' },
      });
      const otherProject = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      await mkWorkflow({ workspaceId: ws2.id });
      await mkWorkflow({ projectId: otherProject.id });
      const theirWs = w.otherWorkspace.id;
      await prisma.workflow.create({
        data: {
          organizationId: w.otherOrg.id,
          workspaceId: theirWs,
          name: 'Theirs',
          enabled: true,
          triggerType: MERGED,
          trigger: { type: MERGED },
          conditions: [],
          actions: [{ type: 'task.set_priority', priority: 'CRITICAL' }],
          createdById: w.outsider.id,
        } as never,
      });
      const t = await mk();
      await merge(t);
      expect(await mergeEvents()).toHaveLength(1); // the event exists...
      expect(await execs()).toHaveLength(0); // ...but nothing outside its scope ran
      expect((await taskRow(t.id)).priority).toBe('MEDIUM');
    });

    it('a disabled, archived or deleted-project workflow, and an archived project', async () => {
      await mkWorkflow({ enabled: false });
      const archived = await mkWorkflow();
      await prisma.workflow.update({
        where: { id: archived.id },
        data: { enabled: false, archivedAt: new Date(), archivedById: w.admin.id },
      });
      const t = await mk();
      await merge(t, { number: 1 });
      expect(await execs()).toHaveLength(0);

      await mkWorkflow();
      const t2 = await mk();
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } });
      await merge(t2, { number: 2 });
      expect(await execs()).toHaveLength(0);
      expect(await comments(t2.id)).toHaveLength(0);
    });

    it('a workflow switched off or archived while its run waits is skipped, not run', async () => {
      const wf = await mkWorkflow();
      const t = await mk();
      const run = await prisma.workflowExecution.create({
        data: {
          organizationId: w.org.id,
          workflowId: wf.id,
          workflowName: wf.name,
          workflowVersion: 1,
          definition: {
            schemaVersion: 1,
            trigger: { type: MERGED },
            conditions: [],
            actions: wf.actions,
          } as never,
          eventId: randomUUID(),
          eventType: MERGED,
          context: {
            version: 1,
            event: MERGED,
            organizationId: w.org.id,
            workspaceId: w.workspace.id,
            projectId: project.id,
            taskId: t.id,
            repositoryId: repo.id,
            pullRequestNumber: 3,
            actor: { kind: 'system', source: 'github' },
            chain: { depth: 0, ancestorWorkflowIds: [] },
          } as never,
        } as never,
      });
      await prisma.workflow.update({ where: { id: wf.id }, data: { enabled: false } });
      await prisma.outboxEvent.create({
        data: {
          organizationId: w.org.id,
          type: 'workflow.execution.run',
          payload: { executionId: run.id, workflowId: wf.id },
        },
      });
      await settle();
      expect(
        await prisma.workflowExecution.findUniqueOrThrow({ where: { id: run.id } }),
      ).toMatchObject({ status: 'SKIPPED' });
      expect(await comments(t.id)).toHaveLength(0);
    });
  });

  // ============================================================== duplicates
  describe('duplicate and repeated deliveries', () => {
    it('the same delivery sent again creates one run only', async () => {
      await mkWorkflow();
      const t = await mk();
      const delivery = randomUUID();
      const first = await merge(t, { delivery });
      const again = await merge(t, { delivery });
      const third = await merge(t, { delivery });
      expect([first.status, again.body, third.body]).toEqual([
        202,
        expect.anything(),
        expect.anything(),
      ]);
      expect(await prisma.gitHubEvent.count()).toBe(1);
      expect(await execs()).toHaveLength(1);
      expect(await comments(t.id)).toHaveLength(1);
      expect(await mergeEvents()).toHaveLength(1);
    });

    it('simultaneous identical deliveries create one run only', async () => {
      await mkWorkflow();
      const t = await mk();
      const delivery = randomUUID();
      const results = await Promise.all(
        Array.from({ length: 6 }, () => send({ title: `${t.key} x` }, { delivery })),
      );
      expect(results.filter((r) => r.status === 202)).toHaveLength(1);
      await settle();
      expect(await execs()).toHaveLength(1);
      expect(await comments(t.id)).toHaveLength(1);
    });

    it('a second delivery of the same merge (new delivery id), or a merge after reopening, starts nothing more', async () => {
      await mkWorkflow();
      const t = await mk();
      await merge(t, { number: 9 });
      await merge(t, { number: 9 }); // GitHub sent it again under a new delivery id
      await merge(t, { number: 9, action: 'reopened', state: 'open', merged: false });
      await merge(t, { number: 9 }); // merged a second time
      // every delivery was handled cleanly, and the merge was recorded once
      expect(await prisma.gitHubEvent.count({ where: { status: 'FAILED' } })).toBe(0);
      expect(await prisma.gitHubEvent.count({ where: { status: 'PROCESSED' } })).toBe(4);
      expect(
        await prisma.activity.count({ where: { entityId: t.id, type: 'task.pr_merged' } }),
      ).toBe(1);
      expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
      expect(await execs()).toHaveLength(1);
      expect(await comments(t.id)).toHaveLength(1);
      expect(await mergeEvents()).toHaveLength(1);
    });

    it('redelivering the queue message of the merge event or of the run changes nothing', async () => {
      await mkWorkflow();
      const t = await mk();
      await merge(t);
      const before = { execs: await execs(), comments: (await comments(t.id)).length };
      // dispatch every stored message again, as an "at least once" queue may
      await prisma.outboxEvent.updateMany({ data: { status: 'PENDING', dispatchedAt: null } });
      await settle();
      expect((await execs()).map((e) => e.id)).toEqual(before.execs.map((e) => e.id));
      expect((await comments(t.id)).length).toBe(before.comments);
      expect(await execs()).toHaveLength(1);
    });

    it('two merged pull requests for one task start two runs (they are different merges)', async () => {
      await mkWorkflow();
      const t = await mk();
      await merge(t, { number: 1 });
      await merge(t, { number: 2 });
      expect(await execs()).toHaveLength(2);
    });
  });

  // ================================================ failure, retry, Phase 9
  describe('failure and retry', () => {
    it('keeps a failed run FAILED with its reason, and a manager can retry it from the failed step', async () => {
      const wf = await mkWorkflow({
        actions: [
          { type: 'task.add_comment', text: 'Once only' },
          { type: 'task.assign', userId: w.outsider.id }, // not a member: fails for good
          { type: 'task.set_priority', priority: 'CRITICAL' },
        ],
      });
      const t = await mk();
      await merge(t);
      const [failed] = await execs();
      expect(failed).toMatchObject({
        status: 'FAILED',
        nextStep: 1,
        error: 'Every assignee must be a member of this organization',
      });
      expect(await comments(t.id)).toHaveLength(1);
      expect((await taskRow(t.id)).priority).toBe('MEDIUM');
      // the GitHub side is done: the link is merged and the merge event was handled once
      expect((await prisma.taskGitHubLink.findFirstOrThrow()).prState).toBe('MERGED');

      expect(
        (await w.member.b.post(orgUrl(`/workflows/${wf.id}/executions/${failed!.id}/retry`)))
          .status,
      ).toBe(403);
      await prisma.organizationMember.create({
        data: { organizationId: w.org.id, userId: w.outsider.id, role: 'MEMBER' },
      });
      try {
        await w.admin.b
          .post(orgUrl(`/workflows/${wf.id}/executions/${failed!.id}/retry`))
          .expect(200);
        await settle();
        expect(
          await prisma.workflowExecution.findUniqueOrThrow({ where: { id: failed!.id } }),
        ).toMatchObject({ status: 'SUCCEEDED', error: null });
        expect(await comments(t.id)).toHaveLength(1); // not repeated
        expect((await taskRow(t.id)).priority).toBe('CRITICAL');
        const logs = await prisma.workflowExecutionLog.findMany({
          where: { executionId: failed!.id },
          orderBy: [{ stepIndex: 'asc' }, { attempt: 'asc' }],
        });
        expect(logs.map((l) => [l.stepIndex, l.status])).toEqual([
          [0, 'SUCCEEDED'],
          [1, 'FAILED'],
          [1, 'SUCCEEDED'],
          [2, 'SUCCEEDED'],
        ]);
        expect(await execs()).toHaveLength(1); // the retry reused the same run
      } finally {
        await prisma.organizationMember.deleteMany({
          where: { userId: w.outsider.id, organizationId: w.org.id },
        });
      }
    });

    it('a run that fails does not undo or repeat the GitHub handling, nor does it stop other workflows', async () => {
      await mkWorkflow({
        name: 'Broken',
        actions: [{ type: 'task.assign', userId: w.outsider.id }],
      });
      await mkWorkflow({ name: 'Fine' });
      const t = await mk();
      await merge(t);
      const rows = await execs();
      expect(rows.map((r) => r.status).sort()).toEqual(['FAILED', 'SUCCEEDED']);
      expect(await prisma.gitHubEvent.count({ where: { status: 'PROCESSED' } })).toBe(1);
      expect(await comments(t.id)).toHaveLength(1);
    });
  });

  describe('Phase 9 behaviour is unchanged', () => {
    it('still links the task, records the merge and completes the task when the project says so', async () => {
      await w.pm.b
        .patch(orgUrl(`/projects/${project.id}`))
        .send({ githubMergeCompletes: true })
        .expect(200);
      const t = await mk();
      await merge(t, { number: 5 });
      const detail = (await w.pm.b.get(orgUrl(`/tasks/${t.id}`)).expect(200)).body.task;
      expect(detail.status).toBe('COMPLETED');
      expect(detail.githubLinks).toEqual([
        expect.objectContaining({ externalId: '5', prState: 'MERGED' }),
      ]);
      const types = (await prisma.activity.findMany({ where: { entityId: t.id } })).map(
        (a) => a.type,
      );
      expect(types).toEqual(expect.arrayContaining(['task.pr_linked', 'task.pr_merged']));
      expect(await execs()).toHaveLength(0); // no workflow existed: nothing else happened
      expect(await mergeEvents()).toHaveLength(1);
    });

    it('completing a task by merge can also start status workflows, as before, from the system actor', async () => {
      await w.pm.b
        .patch(orgUrl(`/projects/${project.id}`))
        .send({ githubMergeCompletes: true })
        .expect(200);
      const wf = await mkWorkflow({
        triggerType: 'task.status_changed',
        trigger: { type: 'task.status_changed', to: 'COMPLETED' },
        actions: [{ type: 'task.add_comment', text: 'Done via GitHub' }],
      });
      const t = await mk();
      await merge(t);
      const [ex] = await execs();
      expect(ex).toMatchObject({
        workflowId: wf.id,
        status: 'SUCCEEDED',
        eventType: 'task.status_changed',
        depth: 0,
      });
    });
  });
});
