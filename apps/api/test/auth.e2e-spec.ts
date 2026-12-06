import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  browser,
  createTestApp,
  registerUser,
  resetDatabase,
  setCookies,
  STRONG_PASSWORD,
} from './helpers';

describe('Authentication (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDatabase(app);
  });

  describe('registration', () => {
    it('creates an account, hides the password hash and sets secure cookies', async () => {
      const res = await browser(app)
        .post('/api/v1/auth/register')
        .send({ name: 'Ada Lovelace', email: 'ada@example.com', password: STRONG_PASSWORD });

      expect(res.status).toBe(201);
      expect(res.body.user).toMatchObject({ email: 'ada@example.com', name: 'Ada Lovelace' });
      expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|argon2/i);

      const cookies = setCookies(res);
      const access = cookies.find((c) => c.startsWith('ws_access='));
      const refresh = cookies.find((c) => c.startsWith('ws_refresh='));
      for (const cookie of [access, refresh]) {
        expect(cookie).toMatch(/HttpOnly/i);
        expect(cookie).toMatch(/SameSite=Lax/i);
      }
      expect(refresh).toMatch(/Path=\/api\/v1\/auth/);
    });

    it('stores an Argon2id hash, never the plain password', async () => {
      await registerUser(browser(app), 'ada@example.com');
      const stored = await prisma.user.findUniqueOrThrow({ where: { email: 'ada@example.com' } });
      expect(stored.passwordHash).toMatch(/^\$argon2id\$/);
      expect(stored.passwordHash).not.toContain(STRONG_PASSWORD);
    });

    it('stores only a hash of the refresh token', async () => {
      const b = browser(app);
      const res = await b
        .post('/api/v1/auth/register')
        .send({ name: 'Ada', email: 'ada@example.com', password: STRONG_PASSWORD });
      const rawRefresh = /ws_refresh=([^;]+)/.exec(setCookies(res).join(';'))?.[1] ?? '';
      expect(rawRefresh.length).toBeGreaterThan(20);
      const rows = await prisma.refreshToken.findMany();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.tokenHash).not.toBe(rawRefresh);
    });

    it('lowercases emails and rejects duplicates regardless of case', async () => {
      await registerUser(browser(app), 'Ada@Example.com');
      const stored = await prisma.user.findMany();
      expect(stored[0]?.email).toBe('ada@example.com');

      const dup = await browser(app)
        .post('/api/v1/auth/register')
        .send({ name: 'Other', email: 'ADA@example.COM', password: STRONG_PASSWORD });
      expect(dup.status).toBe(409);
    });

    it.each([
      ['too short', 'Ab1'],
      ['no uppercase', 'alllowercase123'],
      ['no number', 'NoNumbersHereAtAll'],
    ])('rejects a weak password (%s)', async (_label, password) => {
      const res = await browser(app)
        .post('/api/v1/auth/register')
        .send({ name: 'Ada', email: 'ada@example.com', password });
      expect(res.status).toBe(400);
      expect(res.body.details[0].field).toBe('password');
    });

    it('rejects an invalid email', async () => {
      const res = await browser(app)
        .post('/api/v1/auth/register')
        .send({ name: 'Ada', email: 'not-an-email', password: STRONG_PASSWORD });
      expect(res.status).toBe(400);
    });
  });

  describe('login', () => {
    it('logs in with correct credentials and can then read the profile', async () => {
      await registerUser(browser(app), 'ada@example.com');
      const b = browser(app);
      const login = await b
        .post('/api/v1/auth/login')
        .send({ email: 'ada@example.com', password: STRONG_PASSWORD });
      expect(login.status).toBe(200);

      const me = await b.get('/api/v1/auth/me');
      expect(me.status).toBe(200);
      expect(me.body.user.email).toBe('ada@example.com');
    });

    it('gives the same error for a wrong password and an unknown email', async () => {
      await registerUser(browser(app), 'ada@example.com');
      const wrongPassword = await browser(app)
        .post('/api/v1/auth/login')
        .send({ email: 'ada@example.com', password: 'WrongPassword1' });
      const unknownEmail = await browser(app)
        .post('/api/v1/auth/login')
        .send({ email: 'nobody@example.com', password: 'WrongPassword1' });

      expect(wrongPassword.status).toBe(401);
      expect(unknownEmail.status).toBe(401);
      expect(wrongPassword.body.message).toBe(unknownEmail.body.message);
    });

    it('records failed and successful logins in the audit log', async () => {
      await registerUser(browser(app), 'ada@example.com');
      await browser(app)
        .post('/api/v1/auth/login')
        .send({ email: 'ada@example.com', password: 'WrongPassword1' });
      await browser(app)
        .post('/api/v1/auth/login')
        .send({ email: 'ada@example.com', password: STRONG_PASSWORD });
      const actions = (await prisma.auditLog.findMany()).map((a) => a.action);
      expect(actions).toEqual(
        expect.arrayContaining(['auth.registered', 'auth.login_failed', 'auth.login']),
      );
    });
  });

  describe('protecting private routes', () => {
    it('rejects requests with no cookie', async () => {
      const res = await browser(app).get('/api/v1/auth/me');
      expect(res.status).toBe(401);
    });

    it('rejects a garbage token', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Cookie', 'ws_access=not.a.jwt');
      expect(res.status).toBe(401);
    });

    it('rejects a token signed with a different secret', async () => {
      const user = await registerUser(browser(app), 'ada@example.com');
      const forged = await new JwtService({ secret: 'x'.repeat(40) }).signAsync(
        {},
        { subject: user.id },
      );
      const res = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Cookie', `ws_access=${forged}`);
      expect(res.status).toBe(401);
    });

    it('rejects an expired token', async () => {
      const user = await registerUser(browser(app), 'ada@example.com');
      const expired = await new JwtService({ secret: process.env.JWT_ACCESS_SECRET }).signAsync(
        {},
        { subject: user.id, expiresIn: -10 },
      );
      const res = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Cookie', `ws_access=${expired}`);
      expect(res.status).toBe(401);
    });

    it('rejects an unsigned ("alg: none") token', async () => {
      const user = await registerUser(browser(app), 'ada@example.com');
      const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const unsigned = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: user.id })}.`;
      const res = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Cookie', `ws_access=${unsigned}`);
      expect(res.status).toBe(401);
    });

    it('keeps health endpoints public', async () => {
      expect((await request(app.getHttpServer()).get('/api/v1/health')).status).toBe(200);
      const ready = await request(app.getHttpServer()).get('/api/v1/health/ready');
      expect(ready.status).toBe(200);
      expect(ready.body.database).toBe('up');
    });
  });

  describe('CSRF protection', () => {
    it('rejects state-changing requests without the custom header', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'ada@example.com', password: STRONG_PASSWORD });
      expect(res.status).toBe(403);
    });

    it('rejects requests from another origin', async () => {
      const res = await browser(app)
        .post('/api/v1/auth/login')
        .set('Origin', 'https://evil.example')
        .send({ email: 'ada@example.com', password: STRONG_PASSWORD });
      expect(res.status).toBe(403);
    });

    it('allows requests from the configured frontend origin', async () => {
      await registerUser(browser(app), 'ada@example.com');
      const res = await browser(app)
        .post('/api/v1/auth/login')
        .set('Origin', 'http://localhost:5173')
        .send({ email: 'ada@example.com', password: STRONG_PASSWORD });
      expect(res.status).toBe(200);
    });
  });

  describe('refresh tokens', () => {
    it('rotates the refresh token and keeps the session alive', async () => {
      const b = browser(app);
      const reg = await b
        .post('/api/v1/auth/register')
        .send({ name: 'Ada', email: 'ada@example.com', password: STRONG_PASSWORD });
      const first = /ws_refresh=([^;]+)/.exec(setCookies(reg).join(';'))?.[1];

      const refreshed = await b.post('/api/v1/auth/refresh');
      expect(refreshed.status).toBe(200);
      const second = /ws_refresh=([^;]+)/.exec(setCookies(refreshed).join(';'))?.[1];
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
      expect((await b.get('/api/v1/auth/me')).status).toBe(200);
    });

    it('detects reuse of an old token and revokes the whole session chain', async () => {
      const b = browser(app);
      const reg = await b
        .post('/api/v1/auth/register')
        .send({ name: 'Ada', email: 'ada@example.com', password: STRONG_PASSWORD });
      const stolen = /ws_refresh=([^;]+)/.exec(setCookies(reg).join(';'))?.[1] ?? '';

      expect((await b.post('/api/v1/auth/refresh')).status).toBe(200); // legitimate rotation

      // An attacker replays the OLD token...
      const replay = await request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('X-Requested-With', 'worksync')
        .set('Cookie', `ws_refresh=${stolen}`);
      expect(replay.status).toBe(401);

      // ...so the legitimate user's newest token is dead too.
      expect((await b.post('/api/v1/auth/refresh')).status).toBe(401);
      const actions = (await prisma.auditLog.findMany()).map((a) => a.action);
      expect(actions).toContain('auth.refresh_token_reuse_detected');
    });

    it('rejects refresh with no cookie', async () => {
      expect((await browser(app).post('/api/v1/auth/refresh')).status).toBe(401);
    });
  });

  describe('refresh recovery: a lost answer can be repeated (ADR-035, point 9)', () => {
    const newKey = () => randomBytes(16).toString('base64url');
    const refreshWith = (raw: string, key?: string) => {
      const req = request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('X-Requested-With', 'worksync')
        .set('Cookie', `ws_refresh=${raw}`);
      return key === undefined ? req : req.set('X-Refresh-Recovery-Key', key);
    };
    const refreshOf = (res: request.Response) =>
      /ws_refresh=([^;]+)/.exec(setCookies(res).join(';'))?.[1] ?? '';
    const accessOf = (res: request.Response) =>
      /ws_access=([^;]+)/.exec(setCookies(res).join(';'))?.[1] ?? '';
    const actions = async () => (await prisma.auditLog.findMany()).map((a) => a.action);

    /** A signed-in person whose first refresh token is returned. */
    async function signedIn(email = 'ada@example.com') {
      const reg = await browser(app)
        .post('/api/v1/auth/register')
        .send({ name: 'Ada', email, password: STRONG_PASSWORD });
      return refreshOf(reg);
    }
    const familyIsDead = async () =>
      (await prisma.refreshToken.count({ where: { revokedAt: null } })) === 0;

    it('1. a lost answer is recovered: the repeat returns the same new token and a working session', async () => {
      const first = await signedIn();
      const key = newKey();

      const original = await refreshWith(first, key); // the answer to this one is "lost"
      expect(original.status).toBe(200);
      const successor = refreshOf(original);

      const repeat = await refreshWith(first, key);
      expect(repeat.status).toBe(200);
      expect(refreshOf(repeat)).toBe(successor);
      const me = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Cookie', `ws_access=${accessOf(repeat)}`);
      expect(me.status).toBe(200);

      expect(setCookies(repeat).join(';')).toMatch(/ws_refresh=[^;]+;.*HttpOnly/i);
      expect(await prisma.refreshToken.count()).toBe(2); // no second live token was made
      expect(await prisma.refreshToken.count({ where: { revokedAt: null } })).toBe(1);
      const seen = await actions();
      expect(seen).toContain('auth.refresh_recovered');
      expect(seen).not.toContain('auth.refresh_token_reuse_detected');
    });

    it('2. repeating again and again returns the same token, and the session keeps working', async () => {
      const first = await signedIn();
      const key = newKey();
      const successor = refreshOf(await refreshWith(first, key));
      for (let i = 0; i < 3; i++) {
        const again = await refreshWith(first, key);
        expect(again.status).toBe(200);
        expect(refreshOf(again)).toBe(successor);
      }
      expect(await prisma.refreshToken.count()).toBe(2);
      expect((await refreshWith(successor, newKey())).status).toBe(200); // normal use continues
    });

    it('3. a wrong recovery key is theft: the whole family is revoked', async () => {
      const first = await signedIn();
      const successor = refreshOf(await refreshWith(first, newKey()));

      expect((await refreshWith(first, newKey())).status).toBe(401);

      expect(await familyIsDead()).toBe(true);
      expect((await refreshWith(successor)).status).toBe(401); // the newest token died too
      expect(await actions()).toContain('auth.refresh_token_reuse_detected');
    });

    it.each([
      ['no key at all', undefined],
      ['an empty key', ''],
      ['a key that is too short', 'short'],
      ['a key with forbidden characters', 'not a valid key !!!!!!!!!!!!!!'],
    ])('4. %s on a used token keeps the strict reuse behaviour', async (_label, badKey) => {
      const first = await signedIn();
      const successor = refreshOf(await refreshWith(first, newKey()));

      expect((await refreshWith(first, badKey)).status).toBe(401);

      expect(await familyIsDead()).toBe(true);
      expect((await refreshWith(successor)).status).toBe(401);
      expect(await actions()).toContain('auth.refresh_token_reuse_detected');
    });

    it('5. once the successor has been used there is no recovery: the family is revoked', async () => {
      const first = await signedIn();
      const key = newKey();
      const successor = refreshOf(await refreshWith(first, key));
      const next = refreshOf(await refreshWith(successor)); // the person carried on

      expect((await refreshWith(first, key)).status).toBe(401); // right key, too late

      expect(await familyIsDead()).toBe(true);
      expect((await refreshWith(next)).status).toBe(401);
      expect(await actions()).toContain('auth.refresh_token_reuse_detected');
    });

    it('does not recover after logout, and a key from one session never works for another', async () => {
      const key = newKey();
      const aliceFirst = await signedIn('alice@example.com');
      const bobFirst = await signedIn('bob@example.com');
      await refreshWith(aliceFirst, key);
      await refreshWith(bobFirst, key); // the same key value, a different old token

      // Bob's old token with Alice's old token's key pair is just Bob's own pair: it recovers Bob only.
      const bobAgain = await refreshWith(bobFirst, key);
      expect(bobAgain.status).toBe(200);
      const aliceAgain = await refreshWith(aliceFirst, key);
      expect(refreshOf(aliceAgain)).not.toBe(refreshOf(bobAgain));

      // logout ends the family: recovery is refused afterwards
      const out = await request(app.getHttpServer())
        .post('/api/v1/auth/logout')
        .set('X-Requested-With', 'worksync')
        .set('Cookie', `ws_refresh=${refreshOf(aliceAgain)}`);
      expect(out.status).toBe(204);
      expect((await refreshWith(aliceFirst, key)).status).toBe(401);
    });

    it('6. simultaneous repeats of one refresh all succeed with the same token and do not revoke the session', async () => {
      for (let round = 0; round < 5; round++) {
        await resetDatabase(app);
        const first = await signedIn();
        const key = newKey();

        const results = await Promise.all(Array.from({ length: 6 }, () => refreshWith(first, key)));

        expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
        const tokens = new Set(results.map(refreshOf));
        expect(tokens.size).toBe(1);
        expect(await prisma.refreshToken.count()).toBe(2);
        expect(await prisma.refreshToken.count({ where: { revokedAt: null } })).toBe(1);
        expect(await actions()).not.toContain('auth.refresh_token_reuse_detected');
        expect((await refreshWith([...tokens][0]!, newKey())).status).toBe(200); // still alive
      }
    });
  });

  describe('logout', () => {
    it('clears cookies and invalidates the refresh token', async () => {
      const b = browser(app);
      const reg = await b
        .post('/api/v1/auth/register')
        .send({ name: 'Ada', email: 'ada@example.com', password: STRONG_PASSWORD });
      const refreshCookie = /ws_refresh=([^;]+)/.exec(setCookies(reg).join(';'))?.[1] ?? '';

      const out = await b.post('/api/v1/auth/logout');
      expect(out.status).toBe(204);
      expect(setCookies(out).join(';')).toMatch(/ws_access=;/);

      const reuse = await request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('X-Requested-With', 'worksync')
        .set('Cookie', `ws_refresh=${refreshCookie}`);
      expect(reuse.status).toBe(401);
      expect((await b.get('/api/v1/auth/me')).status).toBe(401);
    });
  });

  describe('profile and account', () => {
    it('updates the name and timezone', async () => {
      const b = browser(app);
      await registerUser(b, 'ada@example.com');
      const res = await b
        .patch('/api/v1/users/me')
        .send({ name: 'Ada L.', timezone: 'Asia/Kolkata' });
      expect(res.status).toBe(200);
      expect(res.body.user).toMatchObject({ name: 'Ada L.', timezone: 'Asia/Kolkata' });
    });

    it('accepts time zone aliases such as Asia/Kolkata but rejects made-up ones', async () => {
      const b = browser(app);
      await registerUser(b, 'ada@example.com');
      const ok = await b.patch('/api/v1/users/me').send({ timezone: 'Asia/Kolkata' });
      expect(ok.status).toBe(200);
      const bad = await b.patch('/api/v1/users/me').send({ timezone: 'Mars/Olympus_Mons' });
      expect(bad.status).toBe(400);
      expect(bad.body.details[0].field).toBe('timezone');
    });

    it('refuses to change email or password hash through the profile endpoint', async () => {
      const b = browser(app);
      await registerUser(b, 'ada@example.com');
      for (const body of [
        { email: 'evil@example.com' },
        { passwordHash: 'x' },
        { isActive: false },
      ]) {
        expect((await b.patch('/api/v1/users/me').send(body)).status).toBe(400);
      }
      const stored = await prisma.user.findMany();
      expect(stored[0]?.email).toBe('ada@example.com');
    });

    it('changes the password, ends other sessions and keeps this device logged in', async () => {
      const laptop = browser(app);
      const phone = browser(app);
      await registerUser(laptop, 'ada@example.com');
      await phone
        .post('/api/v1/auth/login')
        .send({ email: 'ada@example.com', password: STRONG_PASSWORD });

      const wrong = await laptop
        .post('/api/v1/users/me/password')
        .send({ currentPassword: 'WrongPassword1', newPassword: 'AnotherStr0ngPass' });
      expect(wrong.status).toBe(401);

      const ok = await laptop
        .post('/api/v1/users/me/password')
        .send({ currentPassword: STRONG_PASSWORD, newPassword: 'AnotherStr0ngPass' });
      expect(ok.status).toBe(200);
      expect((await laptop.get('/api/v1/auth/me')).status).toBe(200);

      // The phone's refresh token was revoked.
      expect((await phone.post('/api/v1/auth/refresh')).status).toBe(401);
      // Old password no longer works, new one does.
      const oldLogin = await browser(app)
        .post('/api/v1/auth/login')
        .send({ email: 'ada@example.com', password: STRONG_PASSWORD });
      expect(oldLogin.status).toBe(401);
      const newLogin = await browser(app)
        .post('/api/v1/auth/login')
        .send({ email: 'ada@example.com', password: 'AnotherStr0ngPass' });
      expect(newLogin.status).toBe(200);
    });

    it('deactivates the account: requires the password, blocks login and kills existing sessions', async () => {
      const b = browser(app);
      await registerUser(b, 'ada@example.com');

      expect(
        (await b.post('/api/v1/users/me/deactivate').send({ password: 'WrongPassword1' })).status,
      ).toBe(401);
      expect(
        (await b.post('/api/v1/users/me/deactivate').send({ password: STRONG_PASSWORD })).status,
      ).toBe(204);

      const attempt = await browser(app)
        .post('/api/v1/auth/login')
        .send({ email: 'ada@example.com', password: STRONG_PASSWORD });
      expect(attempt.status).toBe(401);

      // Even an access token issued before deactivation stops working immediately.
      const user = await prisma.user.findUniqueOrThrow({ where: { email: 'ada@example.com' } });
      const oldToken = await new JwtService({ secret: process.env.JWT_ACCESS_SECRET }).signAsync(
        {},
        { subject: user.id, expiresIn: 600 },
      );
      const res = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Cookie', `ws_access=${oldToken}`);
      expect(res.status).toBe(401);
      expect(user.isActive).toBe(false);
    });
  });

  describe('safe errors and headers', () => {
    it('returns a consistent error shape with a request id and no internals', async () => {
      const res = await browser(app).get('/api/v1/does-not-exist');
      expect(res.status).toBe(404); // no such route: nothing to protect, nothing leaked
      expect(res.body).toMatchObject({ statusCode: 404 });
      expect(res.body.requestId).toBeDefined();
      expect(JSON.stringify(res.body)).not.toMatch(/stack|node_modules|at .*\.ts/);
    });

    it('sets secure HTTP headers and hides the framework', async () => {
      const res = await request(app.getHttpServer()).get('/api/v1/health');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-request-id']).toBeDefined();
    });
  });
});
