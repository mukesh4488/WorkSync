import { TEST_TOKEN_KEY } from './github-test-env';
import type { INestApplication } from '@nestjs/common';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { TokenCrypto } from '../src/github/token-crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { buildWorld, resetProjectData, World } from './project-helpers';

const API = '/api/v1';
const crypto = new TokenCrypto(TEST_TOKEN_KEY);

/** Signed webhook deliveries against the real intake route, with fixture payloads. */
describe('GitHub webhook intake (e2e, signed fixtures)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let repoId: string;
  let secret: string;
  let n = 0;

  const sign = (body: Buffer | string, key = secret) =>
    `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;

  const pullRequest = (over: Record<string, unknown> = {}, action = 'opened') => ({
    action,
    number: 42,
    pull_request: {
      number: 42,
      title: 'ACME-7 Add login',
      html_url: 'https://github.com/acme/api/pull/42',
      state: 'open',
      merged: false,
      head: { ref: 'feature/acme-7-login' },
      body: 'long private description',
      user: { login: 'dev', email: 'dev@example.com' },
    },
    repository: { id: 555, full_name: 'acme/api' },
    sender: { login: 'dev', email: 'sender@example.com' },
    ...over,
  });

  /** Sends a delivery exactly as GitHub would: raw JSON bytes, signature, event and delivery id. */
  function deliver(
    payload: unknown,
    opts: {
      repo?: string;
      key?: string;
      event?: string | null;
      delivery?: string | null;
      signature?: string | null;
      raw?: Buffer;
    } = {},
  ) {
    const raw = opts.raw ?? Buffer.from(JSON.stringify(payload));
    const req = request(app.getHttpServer())
      .post(`${API}/webhooks/github/${opts.repo ?? repoId}`)
      .set('Content-Type', 'application/json')
      .set('User-Agent', 'GitHub-Hookshot/test');
    if (opts.event !== null) req.set('X-GitHub-Event', opts.event ?? 'pull_request');
    if (opts.delivery !== null) req.set('X-GitHub-Delivery', opts.delivery ?? randomUUID());
    if (opts.signature !== null)
      req.set('X-Hub-Signature-256', opts.signature ?? sign(raw, opts.key));
    return req.send(raw.toString('utf8')); // a string goes out byte for byte
  }

  async function mkRepo(workspaceId = w.workspace.id, orgId = w.org.id, active = true) {
    n += 1;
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
    const s = randomBytes(32).toString('hex');
    await prisma.gitHubRepository.create({
      data: {
        id,
        organizationId: orgId,
        integrationId: integration.id,
        workspaceId,
        githubRepoId: n === 1 ? '555' : String(555 + n),
        fullName: `acme/r${n}`,
        isActive: active,
        webhookSecretEnc: crypto.encrypt(s, `github-webhook:${orgId}:${id}`),
      },
    });
    return { id, secret: s };
  }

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
    await prisma.gitHubIntegration.deleteMany();
    await prisma.outboxEvent.deleteMany();
    n = 0;
    ({ id: repoId, secret } = await mkRepo());
  });

  const counts = async () => ({
    events: await prisma.gitHubEvent.count(),
    outbox: await prisma.outboxEvent.count(),
  });

  describe('accepting a genuine delivery', () => {
    it('stores the event and one outbox message together, and answers 202', async () => {
      const res = await deliver(pullRequest()).expect(202);
      expect(res.body).toEqual({ outcome: 'queued' });
      const event = await prisma.gitHubEvent.findFirstOrThrow();
      expect(event).toMatchObject({
        repositoryId: repoId,
        organizationId: w.org.id,
        eventType: 'pull_request',
        action: 'opened',
        status: 'RECEIVED',
      });
      const out = await prisma.outboxEvent.findFirstOrThrow();
      expect(out).toMatchObject({
        type: 'github.event.received',
        status: 'PENDING',
        organizationId: w.org.id,
        dedupeKey: `github.event:${event.id}`,
        payload: { eventId: event.id },
      });
    });

    it('needs no login and no CSRF header (GitHub sends neither)', async () => {
      await deliver(pullRequest()).expect(202); // plain supertest: no cookie, no X-Requested-With
    });

    it('keeps only the fields it needs, never the description or personal data', async () => {
      await deliver(pullRequest()).expect(202);
      const event = await prisma.gitHubEvent.findFirstOrThrow();
      expect(event.payload).toEqual({
        action: 'opened',
        number: 42,
        pullRequest: {
          title: 'ACME-7 Add login',
          url: 'https://github.com/acme/api/pull/42',
          state: 'open',
          merged: false,
          headRef: 'feature/acme-7-login',
        },
      });
      expect(JSON.stringify(event)).not.toMatch(/example\.com|private description/);
    });

    it('records a merge', async () => {
      const merged = pullRequest({}, 'closed');
      (merged.pull_request as Record<string, unknown>).merged = true;
      (merged.pull_request as Record<string, unknown>).state = 'closed';
      await deliver(merged).expect(202);
      const event = await prisma.gitHubEvent.findFirstOrThrow();
      expect(event.payload).toMatchObject({
        action: 'closed',
        pullRequest: { merged: true, state: 'closed' },
      });
    });

    it('accepts a large body that is under the limit', async () => {
      const big = pullRequest();
      (big.pull_request as Record<string, unknown>).body = 'x'.repeat(1_500_000);
      await deliver(big).expect(202);
    });

    it('does not depend on the content type', async () => {
      const raw = Buffer.from(JSON.stringify(pullRequest()));
      await request(app.getHttpServer())
        .post(`${API}/webhooks/github/${repoId}`)
        .set('Content-Type', 'text/plain')
        .set('X-GitHub-Event', 'pull_request')
        .set('X-GitHub-Delivery', randomUUID())
        .set('X-Hub-Signature-256', sign(raw))
        .send(raw.toString('utf8'))
        .expect(202);
    });

    it('verifies the exact bytes, even with unusual spacing', async () => {
      const raw = Buffer.from(JSON.stringify(pullRequest(), null, 4) + '\n\n');
      await deliver(null, { raw }).expect(202);
    });
  });

  describe('signature verification', () => {
    it('refuses a body changed after signing', async () => {
      const raw = Buffer.from(JSON.stringify(pullRequest()));
      const signature = sign(raw);
      const tampered = Buffer.from(raw.toString().replace('ACME-7', 'ACME-8'));
      await deliver(null, { raw: tampered, signature }).expect(401);
      expect(await counts()).toEqual({ events: 0, outbox: 0 });
    });

    it('refuses a signature made with the wrong secret', async () => {
      await deliver(pullRequest(), { key: 'not-the-secret' }).expect(401);
      expect(await counts()).toEqual({ events: 0, outbox: 0 });
    });

    it("refuses another repository's secret (each repository has its own)", async () => {
      const other = await mkRepo();
      await deliver(pullRequest(), { key: other.secret }).expect(401);
      await deliver(pullRequest(), { repo: other.id, key: secret }).expect(401);
      expect(await counts()).toEqual({ events: 0, outbox: 0 });
    });

    it.each([
      ['missing', null],
      ['empty', ''],
      ['wrong algorithm', `sha1=${'a'.repeat(40)}`],
      ['no prefix', 'a'.repeat(64)],
      ['too short', `sha256=${'a'.repeat(62)}`],
      ['too long', `sha256=${'a'.repeat(66)}`],
      ['not hex', `sha256=${'z'.repeat(64)}`],
      ['uppercase hex of a wrong value', `sha256=${'A'.repeat(64)}`],
    ])('refuses a %s signature header', async (_name, signature) => {
      await deliver(pullRequest(), { signature }).expect(401);
      expect(await counts()).toEqual({ events: 0, outbox: 0 });
    });

    it('checks the signature BEFORE looking at the content', async () => {
      // Garbage that is not JSON, with a bad signature: 401 (not 400) proves the order.
      await deliver(null, {
        raw: Buffer.from('not json'),
        signature: `sha256=${'0'.repeat(64)}`,
      }).expect(401);
    });

    it('does not leak the secret or signature in the error', async () => {
      const res = await deliver(pullRequest(), { key: 'wrong' }).expect(401);
      expect(JSON.stringify(res.body)).not.toContain(secret);
      expect(res.text).not.toMatch(/sha256|stack|at Object/);
    });
  });

  describe('repository lookup', () => {
    it('answers 404 for an unknown repository, a malformed id, and an inactive repository', async () => {
      await deliver(pullRequest(), { repo: randomUUID() }).expect(404);
      await deliver(pullRequest(), { repo: 'not-a-uuid' }).expect(404);
      await prisma.gitHubRepository.update({ where: { id: repoId }, data: { isActive: false } });
      await deliver(pullRequest()).expect(404);
      expect(await counts()).toEqual({ events: 0, outbox: 0 });
    });

    it('refuses a delivery that names a different GitHub repository', async () => {
      await deliver(pullRequest({ repository: { id: 999, full_name: 'evil/other' } })).expect(400);
      expect(await counts()).toEqual({ events: 0, outbox: 0 });
    });

    it('files the event under the repository’s own organization', async () => {
      const other = await mkRepo(w.otherWorkspace.id, w.otherOrg.id);
      await deliver(pullRequest({ repository: { id: 556 + 1 } }), {
        repo: other.id,
        key: other.secret,
      }).expect(202);
      const event = await prisma.gitHubEvent.findFirstOrThrow();
      expect(event.organizationId).toBe(w.otherOrg.id);
    });
  });

  describe('headers and content', () => {
    it('requires the event and delivery headers (after the signature)', async () => {
      await deliver(pullRequest(), { event: null }).expect(400);
      await deliver(pullRequest(), { delivery: null }).expect(400);
      await deliver(pullRequest(), { delivery: 'x'.repeat(200) }).expect(400);
      await deliver(pullRequest(), { event: 'Pull Request!' }).expect(400);
      expect(await counts()).toEqual({ events: 0, outbox: 0 });
    });

    it('refuses a signed body that is not a JSON object', async () => {
      for (const text of ['not json', '[]', '"str"', '123', 'null']) {
        await deliver(null, { raw: Buffer.from(text) }).expect(400);
      }
    });

    it('answers a ping without storing anything', async () => {
      const res = await deliver(
        { zen: 'Keep it logically awesome.', repository: { id: 555 } },
        { event: 'ping' },
      ).expect(200);
      expect(res.body).toEqual({ outcome: 'pong' });
      expect(await counts()).toEqual({ events: 0, outbox: 0 });
    });

    it('ignores events it does not use, storing no content and queueing nothing', async () => {
      await deliver(
        { ref: 'refs/heads/main', repository: { id: 555 }, commits: [{ message: 'secret' }] },
        { event: 'push' },
      ).expect(200);
      await deliver(pullRequest({}, 'labeled')).expect(200);
      const events = await prisma.gitHubEvent.findMany({ orderBy: { receivedAt: 'asc' } });
      expect(events.map((e) => e.status)).toEqual(['IGNORED', 'IGNORED']);
      expect(JSON.stringify(events)).not.toContain('secret');
      expect((await counts()).outbox).toBe(0);
    });

    it('ignores a pull_request event that is malformed', async () => {
      await deliver({ action: 'opened', repository: { id: 555 } }).expect(200);
      await deliver(
        pullRequest({ number: -3, pull_request: { title: 'x', head: { ref: 'a' } } }),
      ).expect(200);
      expect((await counts()).outbox).toBe(0);
    });
  });

  describe('duplicates and retries', () => {
    it('treats a repeated delivery id as already handled', async () => {
      const delivery = randomUUID();
      await deliver(pullRequest(), { delivery }).expect(202);
      const again = await deliver(pullRequest(), { delivery }).expect(200);
      expect(again.body).toEqual({ outcome: 'duplicate' });
      expect(await counts()).toEqual({ events: 1, outbox: 1 });
    });

    it('stays at one event when the same delivery arrives many times at once', async () => {
      const delivery = randomUUID();
      const results = await Promise.all(
        Array.from({ length: 8 }, () => deliver(pullRequest(), { delivery })),
      );
      expect(results.filter((r) => r.status === 202)).toHaveLength(1);
      expect(results.every((r) => [200, 202].includes(r.status))).toBe(true);
      expect(await counts()).toEqual({ events: 1, outbox: 1 });
    });

    it('lets two repositories use the same delivery id independently', async () => {
      const other = await mkRepo();
      const delivery = randomUUID();
      await deliver(pullRequest(), { delivery }).expect(202);
      await deliver(pullRequest({ repository: { id: 556 + 1 } }), {
        delivery,
        repo: other.id,
        key: other.secret,
      }).expect(202);
      expect((await counts()).events).toBe(2);
    });
  });

  describe('size and rate limits', () => {
    it('refuses a body over the limit with 413 and no internals', async () => {
      const huge = Buffer.alloc(2 * 1024 * 1024 + 10, 'a');
      const res = await deliver(null, { raw: huge, signature: sign(huge) });
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ statusCode: 413, message: 'Payload too large' });
      expect(res.text).not.toMatch(/stack|node_modules/);
      expect(await counts()).toEqual({ events: 0, outbox: 0 });
    });

    it('throttles a flood from one address', async () => {
      process.env.THROTTLE_DISABLED = 'false';
      try {
        const statuses: number[] = [];
        for (let i = 0; i < 305; i++) {
          statuses.push(
            (await deliver(pullRequest(), { signature: `sha256=${'0'.repeat(64)}` })).status,
          );
        }
        expect(statuses.slice(0, 300).every((s) => s === 401)).toBe(true);
        expect(statuses.slice(300).every((s) => s === 429)).toBe(true);
      } finally {
        process.env.THROTTLE_DISABLED = 'true';
      }
    }, 60_000);
  });

  describe('the rest of the API keeps its protections', () => {
    it('still requires the CSRF header on other POST routes', async () => {
      const login = await request(app.getHttpServer())
        .post(`${API}/auth/login`)
        .set('X-Requested-With', 'worksync')
        .send({ email: w.owner.email, password: 'Str0ngPassword!' })
        .expect(200);
      const cookie = login.headers['set-cookie'] as unknown as string[];
      await request(app.getHttpServer())
        .post(`${API}/organizations/${w.org.id}/github/connect`)
        .set('Cookie', cookie)
        .expect(403);
    });

    it('does not let the webhook route be used to read anything', async () => {
      await request(app.getHttpServer()).get(`${API}/webhooks/github/${repoId}`).expect(404);
    });
  });
});
