import { FAKE_GITHUB_PORT, TEST_TOKEN_KEY } from './github-test-env';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app-setup';
import { GitHubConfig } from '../src/github/github-config.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { TokenCrypto } from '../src/github/token-crypto';
import { fakeRepo, FakeGitHub } from './fake-github';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, resetProjectData, World } from './project-helpers';

const KEY = TEST_TOKEN_KEY;
const API = '/api/v1';

/** Connecting GitHub and choosing repositories, against a fake GitHub (ADR-030). */
describe('GitHub connection (e2e, fake GitHub)', () => {
  const gh = new FakeGitHub();
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let base: string;

  beforeAll(async () => {
    await gh.start(FAKE_GITHUB_PORT);
    gh.addUser('octo', 101);
    gh.addUser('other', 202);
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    base = `${API}/organizations/${w.org.id}/github`;
  });
  afterAll(async () => {
    await app.close();
    await gh.stop();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.gitHubIntegration.deleteMany();
    await prisma.gitHubOAuthState.deleteMany();
    gh.reset();
    gh.repos = [
      fakeRepo(1, 'acme/api'),
      fakeRepo(2, 'acme/web'),
      fakeRepo(3, 'acme/readonly', false),
    ];
  });

  /** Runs the whole OAuth round trip as `user`, returning the callback response. */
  async function connect(user = w.owner, login = 'octo') {
    const start = await user.b.post(`${base}/connect`).expect(200);
    const state = new URL(start.body.url).searchParams.get('state')!;
    const res = await user.b.get(`${API}/github/callback`).query({ code: `code-${login}`, state });
    return { res, state, url: start.body.url as string };
  }
  const attach = (user = w.owner, githubRepoId = '1', workspaceId = w.workspace.id) =>
    user.b.post(`${base}/repositories`).send({ workspaceId, githubRepoId });

  describe('permissions', () => {
    it('hides everything from an outsider', async () => {
      await w.outsider.b.get(base).expect(404);
      await w.outsider.b.post(`${base}/connect`).expect(404);
      await w.outsider.b.get(`${base}/repositories/available`).expect(404);
    });

    it.each(['pm', 'dev', 'member', 'viewer'] as const)(
      'refuses %s every management action',
      async (who) => {
        const u = w[who];
        await u.b.post(`${base}/connect`).expect(403);
        await u.b.delete(base).expect(403);
        await u.b.get(`${base}/repositories/available`).expect(403);
        await u.b
          .post(`${base}/repositories`)
          .send({ workspaceId: w.workspace.id, githubRepoId: '1' })
          .expect(403);
        await u.b
          .delete(`${base}/repositories/${'0'.repeat(8)}-0000-4000-8000-000000000000`)
          .expect(403);
      },
    );

    it.each(['owner', 'admin', 'pm', 'dev', 'member', 'viewer'] as const)(
      'lets %s read the status',
      async (who) => {
        const res = await w[who].b.get(base).expect(200);
        expect(res.body).toEqual({
          configured: true,
          connected: false,
          login: null,
          connectedAt: null,
          repositories: [],
        });
      },
    );

    it('lets an Admin connect', async () => {
      const { res } = await connect(w.admin);
      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(/settings\/integrations\?github=connected$/);
    });
  });

  describe('connecting', () => {
    it('sends the browser to GitHub with a state, the right scopes and callback', async () => {
      const { url } = await connect();
      const u = new URL(url);
      expect(u.origin).toBe(gh.url);
      expect(u.searchParams.get('client_id')).toBe('test-client');
      expect(u.searchParams.get('redirect_uri')).toBe(
        'https://api.example.test/api/v1/github/callback',
      );
      expect(u.searchParams.get('scope')).toBe('repo write:repo_hook');
      expect(u.searchParams.get('state')).toMatch(/^[a-f0-9]{64}$/);
    });

    it('stores the state only as a hash', async () => {
      const { state } = await connect();
      const rows = await prisma.gitHubOAuthState.findMany();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.stateHash).not.toBe(state);
      expect(JSON.stringify(rows)).not.toContain(state);
    });

    it('connects, redirecting to the settings page, and shows the login', async () => {
      const { res } = await connect();
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(
        `http://localhost:5173/o/${w.org.slug}/settings/integrations?github=connected`,
      );
      const status = await w.member.b.get(base).expect(200);
      expect(status.body).toMatchObject({ connected: true, login: 'octo' });
    });

    it('stores the token encrypted, bound to the organization, and never returns it', async () => {
      const { res, state } = await connect();
      const row = await prisma.gitHubIntegration.findFirstOrThrow();
      expect(row.accessTokenEnc).not.toContain('tok-octo');
      expect(row.accessTokenEnc.startsWith('v1.')).toBe(true);
      const crypto = new TokenCrypto(KEY);
      expect(crypto.decrypt(row.accessTokenEnc, `github-token:${w.org.id}`)).toBe('tok-octo');
      // Not decryptable as another organization's token:
      expect(() => crypto.decrypt(row.accessTokenEnc, `github-token:${w.otherOrg.id}`)).toThrow();
      const everything = JSON.stringify([
        res.headers,
        res.text,
        (await w.owner.b.get(base)).body,
        (await w.owner.b.get(`${base}/repositories/available`)).body,
      ]);
      expect(everything).not.toContain('tok-octo');
      expect(everything).not.toContain('test-secret');
      expect(everything).not.toContain(state);
    });

    it('refuses a state that is used twice', async () => {
      const { state } = await connect();
      const again = await w.owner.b
        .get(`${API}/github/callback`)
        .query({ code: 'code-octo', state });
      expect(again.headers.location).toMatch(/\/dashboard\?github=invalid$/);
    });

    it('refuses a state started by someone else (a stolen link)', async () => {
      const start = await w.owner.b.post(`${base}/connect`).expect(200);
      const state = new URL(start.body.url).searchParams.get('state')!;
      const res = await w.admin.b.get(`${API}/github/callback`).query({ code: 'code-octo', state });
      expect(res.headers.location).toMatch(/github=invalid$/);
      expect(await prisma.gitHubIntegration.count()).toBe(0);
      // and the rightful owner of the state was not harmed
      const ok = await w.owner.b.get(`${API}/github/callback`).query({ code: 'code-octo', state });
      expect(ok.headers.location).toMatch(/github=connected$/);
    });

    it('refuses an expired state', async () => {
      const start = await w.owner.b.post(`${base}/connect`).expect(200);
      const state = new URL(start.body.url).searchParams.get('state')!;
      await prisma.gitHubOAuthState.updateMany({
        data: {
          createdAt: new Date(Date.now() - 20 * 60_000),
          expiresAt: new Date(Date.now() - 1000),
        },
      });
      const res = await w.owner.b.get(`${API}/github/callback`).query({ code: 'code-octo', state });
      expect(res.headers.location).toMatch(/github=invalid$/);
      expect(await prisma.gitHubIntegration.count()).toBe(0);
    });

    it('refuses a made-up or malformed state, and a missing one', async () => {
      for (const state of ['x', 'a'.repeat(64), undefined]) {
        const res = await w.owner.b
          .get(`${API}/github/callback`)
          .query({ code: 'code-octo', state });
        expect(res.headers.location).toMatch(/github=invalid$/);
      }
    });

    it('requires a logged-in person at the callback', async () => {
      const start = await w.owner.b.post(`${base}/connect`).expect(200);
      const state = new URL(start.body.url).searchParams.get('state')!;
      await request(app.getHttpServer())
        .get(`${API}/github/callback`)
        .query({ code: 'code-octo', state })
        .expect(401);
    });

    it('re-checks the permission when GitHub sends the person back', async () => {
      const start = await w.admin.b.post(`${base}/connect`).expect(200);
      const state = new URL(start.body.url).searchParams.get('state')!;
      await prisma.organizationMember.update({
        where: { organizationId_userId: { organizationId: w.org.id, userId: w.admin.id } },
        data: { role: 'MEMBER' },
      });
      try {
        const res = await w.admin.b
          .get(`${API}/github/callback`)
          .query({ code: 'code-octo', state });
        expect(res.headers.location).toMatch(/github=invalid$/);
        expect(await prisma.gitHubIntegration.count()).toBe(0);
      } finally {
        await prisma.organizationMember.update({
          where: { organizationId_userId: { organizationId: w.org.id, userId: w.admin.id } },
          data: { role: 'ADMIN' },
        });
      }
    });

    it('handles the person declining on GitHub', async () => {
      const start = await w.owner.b.post(`${base}/connect`).expect(200);
      const state = new URL(start.body.url).searchParams.get('state')!;
      const res = await w.owner.b
        .get(`${API}/github/callback`)
        .query({ error: 'access_denied', state });
      expect(res.headers.location).toMatch(/github=denied$/);
    });

    it('handles GitHub rejecting the code', async () => {
      const start = await w.owner.b.post(`${base}/connect`).expect(200);
      const state = new URL(start.body.url).searchParams.get('state')!;
      const res = await w.owner.b
        .get(`${API}/github/callback`)
        .query({ code: 'code-nobody', state });
      expect(res.headers.location).toMatch(/github=failed$/);
    });

    it('keeps one open attempt per person', async () => {
      await w.owner.b.post(`${base}/connect`).expect(200);
      await w.owner.b.post(`${base}/connect`).expect(200);
      expect(await prisma.gitHubOAuthState.count()).toBe(1);
    });

    it('records connecting in the audit log without secrets', async () => {
      await connect();
      const rows = await prisma.auditLog.findMany({
        where: { organizationId: w.org.id, action: { startsWith: 'github.' } },
      });
      expect(rows.map((r) => r.action)).toEqual(
        expect.arrayContaining(['github.connect_started', 'github.connected']),
      );
      expect(JSON.stringify(rows)).not.toMatch(/tok-octo|test-secret/);
    });
  });

  describe('repositories', () => {
    beforeEach(async () => {
      await connect();
    });

    it('lists only repositories the account can administer, marking attached ones', async () => {
      await attach(w.owner, '1').expect(201);
      const res = await w.admin.b.get(`${base}/repositories/available`).expect(200);
      expect(res.body.repositories.map((r: { fullName: string }) => r.fullName)).toEqual([
        'acme/api',
        'acme/web',
      ]);
      const api = res.body.repositories.find(
        (r: { fullName: string }) => r.fullName === 'acme/api',
      );
      expect(api.attachedRepositoryId).toEqual(expect.any(String));
    });

    it('attaches a repository: installs a webhook and keeps its secret encrypted', async () => {
      const res = await attach().expect(201);
      expect(res.body.repository).toMatchObject({
        fullName: 'acme/api',
        githubRepoId: '1',
        isActive: true,
        workspaceId: w.workspace.id,
      });
      expect(gh.hooks).toHaveLength(1);
      const hook = gh.hooks[0]!;
      expect(hook.events).toEqual(['pull_request']);
      expect(hook.url).toBe(
        `https://api.example.test/api/v1/webhooks/github/${res.body.repository.id}`,
      );
      const row = await prisma.gitHubRepository.findFirstOrThrow();
      expect(row.webhookId).toBe(String(hook.id));
      expect(row.webhookSecretEnc).not.toContain(hook.secret);
      const secret = new TokenCrypto(KEY).decrypt(
        row.webhookSecretEnc,
        `github-webhook:${w.org.id}:${row.id}`,
      );
      expect(secret).toBe(hook.secret);
      expect(hook.secret).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(res.body)).not.toContain(hook.secret);
    });

    it('gives every repository its own secret', async () => {
      await attach(w.owner, '1').expect(201);
      await attach(w.owner, '2').expect(201);
      expect(gh.hooks[0]!.secret).not.toBe(gh.hooks[1]!.secret);
    });

    it('sends the token only in the Authorization header', async () => {
      await attach().expect(201);
      for (const call of gh.seen) expect(call.path).not.toContain('tok-');
    });

    it('refuses a workspace from another organization', async () => {
      await attach(w.owner, '1', w.otherWorkspace.id).expect(400);
      await attach(w.owner, '1', '00000000-0000-4000-8000-000000000000').expect(400);
      expect(gh.hooks).toHaveLength(0);
    });

    it('answers 409 for a repository that is already attached', async () => {
      await attach().expect(201);
      await attach().expect(409);
      expect(gh.hooks).toHaveLength(1);
    });

    it('refuses a repository the account cannot administer or cannot see', async () => {
      await attach(w.owner, '3').expect(400);
      await attach(w.owner, '999').expect(404);
      expect(await prisma.gitHubRepository.count()).toBe(0);
      expect(gh.hooks).toHaveLength(0);
    });

    it('validates the request body', async () => {
      await attach(w.owner, 'abc').expect(400);
      await w.owner.b.post(`${base}/repositories`).send({ githubRepoId: '1' }).expect(400);
    });

    it('leaves nothing behind when GitHub will not create the webhook', async () => {
      gh.failHookCreate = true;
      await attach().expect(502);
      expect(await prisma.gitHubRepository.count()).toBe(0);
    });

    it('detaches: removes the webhook on GitHub and the repository here', async () => {
      const { body } = await attach().expect(201);
      await w.owner.b.delete(`${base}/repositories/${body.repository.id}`).expect(204);
      expect(gh.hooks).toHaveLength(0);
      expect(await prisma.gitHubRepository.count()).toBe(0);
    });

    it('cannot detach a repository of another organization', async () => {
      const { body } = await attach().expect(201);
      await w.outsider.b
        .delete(`${API}/organizations/${w.otherOrg.id}/github/repositories/${body.repository.id}`)
        .expect(404);
      expect(await prisma.gitHubRepository.count()).toBe(1);
    });

    it('disconnect removes webhooks, revokes the grant and forgets everything', async () => {
      await attach(w.owner, '1').expect(201);
      await attach(w.owner, '2').expect(201);
      await w.owner.b.delete(base).expect(204);
      expect(gh.hooks).toHaveLength(0);
      expect(gh.revoked).toEqual(['tok-octo']);
      expect(await prisma.gitHubIntegration.count()).toBe(0);
      expect(await prisma.gitHubRepository.count()).toBe(0);
      await w.owner.b.delete(base).expect(404);
    });

    it('refuses to switch to a different GitHub account while repositories are attached', async () => {
      await attach().expect(201);
      const { res } = await connect(w.owner, 'other');
      expect(res.headers.location).toMatch(/github=other_account$/);
      const row = await prisma.gitHubIntegration.findFirstOrThrow();
      expect(row.githubLogin).toBe('octo');
    });

    it('allows reconnecting with the same account', async () => {
      await attach().expect(201);
      const { res } = await connect(w.owner, 'octo');
      expect(res.headers.location).toMatch(/github=connected$/);
      expect(await prisma.gitHubRepository.count()).toBe(1);
    });
  });

  describe('isolation between organizations', () => {
    it('keeps each organization’s connection to itself', async () => {
      await connect();
      const other = await w.outsider.b
        .get(`${API}/organizations/${w.otherOrg.id}/github`)
        .expect(200);
      expect(other.body).toMatchObject({ connected: false, repositories: [] });
      await w.outsider.b
        .get(`${API}/organizations/${w.otherOrg.id}/github/repositories/available`)
        .expect(409);
    });
  });

  describe('when the server has no GitHub settings', () => {
    it('reports not configured and refuses to start a connection', async () => {
      const blank = new Map<string, unknown>([
        ['GITHUB_API_URL', gh.url],
        ['GITHUB_OAUTH_URL', gh.url],
        ['WEB_ORIGIN', 'http://localhost:5173'],
      ]);
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(GitHubConfig)
        .useValue(new GitHubConfig({ get: (k: string) => blank.get(k) } as never))
        .compile();
      const bare = moduleRef.createNestApplication();
      configureApp(bare);
      await bare.init();
      try {
        const login = await request(bare.getHttpServer())
          .post(`${API}/auth/login`)
          .set('X-Requested-With', 'worksync')
          .send({ email: w.owner.email, password: 'Str0ngPassword!' });
        const cookie = login.headers['set-cookie'] as unknown as string[];
        const s = await request(bare.getHttpServer()).get(base).set('Cookie', cookie).expect(200);
        expect(s.body.configured).toBe(false);
        await request(bare.getHttpServer())
          .post(`${base}/connect`)
          .set('Cookie', cookie)
          .set('X-Requested-With', 'worksync')
          .expect(503);
      } finally {
        await bare.close();
      }
    });
  });
});
