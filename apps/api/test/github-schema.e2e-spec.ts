import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

/** The database rules behind the GitHub integration (ADR-030), attacked directly. */
describe('GitHub database rules', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let ws2: { id: string };
  let n = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    ws2 = await prisma.workspace.create({
      data: { organizationId: w.org.id, name: 'Second', slug: 'second' },
    });
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.gitHubIntegration.deleteMany();
    await prisma.gitHubOAuthState.deleteMany();
    await prisma.outboxEvent.deleteMany();
  });

  const integration = (orgId = w.org.id, userId = w.owner.id) =>
    prisma.gitHubIntegration.create({
      data: {
        organizationId: orgId,
        connectedById: userId,
        githubUserId: '1',
        githubLogin: 'octo',
        accessTokenEnc: 'v1.x.y.z',
      },
    });
  const repo = (integrationId: string, workspaceId: string, orgId = w.org.id) => {
    n += 1;
    return prisma.gitHubRepository.create({
      data: {
        organizationId: orgId,
        integrationId,
        workspaceId,
        githubRepoId: String(n),
        fullName: `o/r${n}`,
        webhookSecretEnc: 'v1.x.y.z',
      },
    });
  };
  const mkTaskIn = async (workspaceId: string, orgId = w.org.id, user = w.pm) => {
    const project = await mkProject(user, orgId, workspaceId, `Proj ${++n}`);
    return mkTask(user, orgId, project.id);
  };
  const link = (taskId: string, repositoryId: string, externalId = '1', orgId = w.org.id) =>
    prisma.taskGitHubLink.create({
      data: {
        organizationId: orgId,
        taskId,
        repositoryId,
        kind: 'PULL_REQUEST',
        externalId,
        prState: 'OPEN',
      },
    });

  describe('tenant and workspace isolation', () => {
    it('lets a task be linked to a repository of its own workspace', async () => {
      const r = await repo((await integration()).id, w.workspace.id);
      const t = await mkTaskIn(w.workspace.id);
      await expect(link(t.id, r.id)).resolves.toMatchObject({ prState: 'OPEN' });
    });

    it('refuses a link between a task and a repository of ANOTHER workspace', async () => {
      const r = await repo((await integration()).id, w.workspace.id);
      const t = await mkTaskIn(ws2.id);
      await expect(link(t.id, r.id)).rejects.toThrow(/different workspaces/);
      expect(await prisma.taskGitHubLink.count()).toBe(0);
    });

    it('refuses a link to a task of another organization', async () => {
      const r = await repo((await integration()).id, w.workspace.id);
      const foreign = await mkTaskIn(w.otherWorkspace.id, w.otherOrg.id, w.outsider);
      await expect(link(foreign.id, r.id)).rejects.toThrow();
    });

    it('refuses a repository that points at another organization’s connection or workspace', async () => {
      const mine = await integration();
      await expect(repo(mine.id, w.otherWorkspace.id)).rejects.toThrow();
      const theirs = await integration(w.otherOrg.id, w.outsider.id);
      await expect(repo(theirs.id, w.workspace.id)).rejects.toThrow();
      await expect(repo(theirs.id, w.otherWorkspace.id, w.org.id)).rejects.toThrow();
    });

    it('allows only one connection per organization, and one attachment per repository', async () => {
      const i = await integration();
      await expect(integration()).rejects.toThrow();
      const r = await repo(i.id, w.workspace.id);
      await expect(
        prisma.gitHubRepository.create({
          data: {
            organizationId: w.org.id,
            integrationId: i.id,
            workspaceId: ws2.id,
            githubRepoId: r.githubRepoId,
            fullName: 'x/y',
            webhookSecretEnc: 'v1.x.y.z',
          },
        }),
      ).rejects.toThrow();
    });

    it('does not let a repository move to another workspace', async () => {
      const r = await repo((await integration()).id, w.workspace.id);
      await expect(
        prisma.gitHubRepository.update({ where: { id: r.id }, data: { workspaceId: ws2.id } }),
      ).rejects.toThrow(/cannot be moved/);
      await expect(
        prisma.gitHubRepository.update({ where: { id: r.id }, data: { githubRepoId: '999' } }),
      ).rejects.toThrow(/cannot be moved/);
      await expect(
        prisma.gitHubRepository.update({ where: { id: r.id }, data: { isActive: false } }),
      ).resolves.toBeTruthy();
    });
  });

  describe('deliveries, links and cleanup', () => {
    const event = (repositoryId: string, deliveryId: string) =>
      prisma.gitHubEvent.create({
        data: {
          organizationId: w.org.id,
          repositoryId,
          deliveryId,
          eventType: 'pull_request',
          payload: {},
        },
      });

    it('recognises a repeated delivery per repository, but not across repositories', async () => {
      const i = await integration();
      const [a, b] = [await repo(i.id, w.workspace.id), await repo(i.id, w.workspace.id)];
      await event(a.id, 'd-1');
      await expect(event(a.id, 'd-1')).rejects.toThrow();
      await expect(event(b.id, 'd-1')).resolves.toBeTruthy();
    });

    it('keeps one link per task, repository and pull request', async () => {
      const r = await repo((await integration()).id, w.workspace.id);
      const t = await mkTaskIn(w.workspace.id);
      await link(t.id, r.id, '7');
      await expect(link(t.id, r.id, '7')).rejects.toThrow();
      await expect(link(t.id, r.id, '8')).resolves.toBeTruthy();
    });

    it('removes everything beneath a connection when it is removed, and never touches tasks', async () => {
      const r = await repo((await integration()).id, w.workspace.id);
      const t = await mkTaskIn(w.workspace.id);
      await link(t.id, r.id);
      await event(r.id, 'd-9');
      await prisma.gitHubIntegration.deleteMany();
      expect(await prisma.gitHubRepository.count()).toBe(0);
      expect(await prisma.taskGitHubLink.count()).toBe(0);
      expect(await prisma.gitHubEvent.count()).toBe(0);
      expect(await prisma.task.count({ where: { id: t.id } })).toBe(1);
    });

    it('removes links when the task is deleted', async () => {
      const r = await repo((await integration()).id, w.workspace.id);
      const t = await mkTaskIn(w.workspace.id);
      await link(t.id, r.id);
      await prisma.task.delete({ where: { id: t.id } });
      expect(await prisma.taskGitHubLink.count()).toBe(0);
    });
  });

  describe('OAuth state, outbox and existing data', () => {
    it('stores each OAuth state once and only with a future expiry', async () => {
      const data = {
        stateHash: 'h1',
        organizationId: w.org.id,
        userId: w.owner.id,
        expiresAt: new Date(Date.now() + 600_000),
      };
      await prisma.gitHubOAuthState.create({ data });
      await expect(prisma.gitHubOAuthState.create({ data })).rejects.toThrow();
      await expect(
        prisma.gitHubOAuthState.create({
          data: { ...data, stateHash: 'h2', expiresAt: new Date(Date.now() - 600_000) },
        }),
      ).rejects.toThrow();
    });

    it('refuses the same outbox event twice (dedupe key) and negative attempts', async () => {
      const data = {
        organizationId: w.org.id,
        type: 'github.event.received',
        payload: {},
        dedupeKey: 'k1',
      };
      await prisma.outboxEvent.create({ data });
      await expect(prisma.outboxEvent.create({ data })).rejects.toThrow();
      await expect(
        prisma.outboxEvent.create({ data: { ...data, dedupeKey: 'k2' } }),
      ).resolves.toMatchObject({ status: 'PENDING', attempts: 0 });
      await expect(
        prisma.outboxEvent.create({ data: { ...data, dedupeKey: 'k3', attempts: -1 } }),
      ).rejects.toThrow();
    });

    it('left existing data alone: projects default to "merge does not complete", history keeps its actors', async () => {
      const t = await mkTaskIn(w.workspace.id);
      const project = await prisma.project.findFirstOrThrow({
        where: { tasks: { some: { id: t.id } } },
      });
      expect(project.githubMergeCompletes).toBe(false);
      await prisma.taskHistory.create({
        data: {
          organizationId: w.org.id,
          taskId: t.id,
          actorId: w.pm.id,
          field: 'status',
          oldValue: 'TODO',
          newValue: 'COMPLETED',
        },
      });
      await prisma.taskHistory.create({
        data: {
          organizationId: w.org.id,
          taskId: t.id,
          actorId: null,
          field: 'status',
          oldValue: 'COMPLETED',
          newValue: 'TODO',
        },
      });
      const rows = await prisma.taskHistory.findMany({ where: { taskId: t.id } });
      expect(rows.map((r) => r.actorId).sort()).toEqual([null, w.pm.id].sort());
    });
  });
});
