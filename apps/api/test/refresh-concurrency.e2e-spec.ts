import type { INestApplication } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { TokenService } from '../src/auth/token.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { browser, createTestApp, resetDatabase, setCookies, STRONG_PASSWORD } from './helpers';

/**
 * Refresh tokens under concurrency (ADR-035, point 9). Every change to a token family happens in a
 * transaction that first takes that family's advisory lock, so requests on one family are strictly
 * ordered. These tests do not rely on timing: one request is stopped at the moment it holds the
 * lock (a spy on the lock method), a competing request is started and shown to be WAITING (it
 * appears in pg_locks as an ungranted advisory lock), and only then is the first one released.
 * Both orders are tested, and after every case no usable token may be left behind by a revocation.
 */
describe('Refresh tokens under concurrency (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let tokens: TokenService;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDatabase(app);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ------------------------------------------------------------------ helpers
  const newKey = () => randomBytes(16).toString('base64url');
  const refreshOf = (res: request.Response) =>
    /ws_refresh=([^;]+)/.exec(setCookies(res).join(';'))?.[1] ?? '';

  /** Starts a refresh now and returns a promise for its response. */
  const refreshWith = (raw: string, key?: string): Promise<request.Response> => {
    const req = request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('X-Requested-With', 'worksync')
      .set('Cookie', `ws_refresh=${raw}`);
    return (key === undefined ? req : req.set('X-Refresh-Recovery-Key', key)).then((r) => r);
  };
  const logoutWith = (raw: string): Promise<request.Response> =>
    request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('X-Requested-With', 'worksync')
      .set('Cookie', `ws_refresh=${raw}`)
      .then((r) => r);

  async function signUp(email: string) {
    const res = await browser(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Ada', email, password: STRONG_PASSWORD });
    return { token: refreshOf(res), userId: res.body.user.id as string };
  }
  /** A second sign-in of the same person: a different family. */
  async function signInAgain(email: string) {
    const res = await browser(app)
      .post('/api/v1/auth/login')
      .send({ email, password: STRONG_PASSWORD });
    return refreshOf(res);
  }

  const live = () => prisma.refreshToken.count({ where: { revokedAt: null } });
  const total = () => prisma.refreshToken.count();
  const reuseEvents = () =>
    prisma.auditLog.count({ where: { action: 'auth.refresh_token_reuse_detected' } });
  const recoveredEvents = () =>
    prisma.auditLog.count({ where: { action: 'auth.refresh_recovered' } });

  type LockFn = (tx: unknown, id: string) => Promise<void>;

  /**
   * Stops the NEXT request that takes a family lock, right after it has the lock, until release().
   * Later requests take the lock normally (so they really wait for it in the database).
   */
  function holdNextLock() {
    const internals = tokens as unknown as { lockFamily: LockFn; lockUserFamilies: LockFn };
    let holdingResolve!: () => void;
    let releaseResolve!: () => void;
    const holding = new Promise<void>((r) => (holdingResolve = r));
    const gate = new Promise<void>((r) => (releaseResolve = r));
    let first = true;
    // Both ways of taking family locks (one family; all of a user's families) go through the gate.
    for (const name of ['lockFamily', 'lockUserFamilies'] as const) {
      const original = internals[name].bind(tokens);
      jest.spyOn(internals, name).mockImplementation(async (tx, id) => {
        await original(tx, id);
        if (first) {
          first = false;
          holdingResolve();
          await gate;
        }
      });
    }
    return { holding, release: releaseResolve };
  }

  /** Waits until a request is queued behind a family lock (observable in the database). */
  async function waitUntilQueued(): Promise<void> {
    for (let i = 0; i < 1000; i++) {
      const [row] = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      if (row && row.n > 0) return;
      await new Promise((r) => setTimeout(r, 5)); // poll interval, bounded by the loop count
    }
    throw new Error('no request is waiting for the family lock');
  }

  /** Runs `first` while holding the lock, starts `second`, shows it waiting, then lets both finish. */
  async function inOrder<A, B>(first: () => Promise<A>, second: () => Promise<B>) {
    const gate = holdNextLock();
    const a = first();
    try {
      // `first` must own the family lock before anything else happens. If it finishes without ever
      // taking one, the lock is missing from that code path: fail at once instead of waiting.
      const state = await Promise.race([
        gate.holding.then(() => 'holding' as const),
        a.then(
          () => 'finished' as const,
          () => 'finished' as const,
        ),
      ]);
      if (state !== 'holding')
        throw new Error('the first request finished without taking a family lock');
      const b = second();
      await waitUntilQueued(); // `second` is blocked behind it, not running beside it
      gate.release();
      return { first: await a, second: await b };
    } finally {
      gate.release(); // never leave a request stuck on the gate, whatever failed
    }
  }

  // ------------------------------------------------------------------ same key
  it('same key, concurrent: the second request gets exactly the same new token, nothing is revoked', async () => {
    const { token } = await signUp('ada@example.com');
    const key = newKey();

    const r = await inOrder(
      () => refreshWith(token, key),
      () => refreshWith(token, key),
    );

    expect(r.first.status).toBe(200);
    expect(r.second.status).toBe(200);
    expect(refreshOf(r.second)).toBe(refreshOf(r.first)); // the exact same unused successor
    expect(await total()).toBe(2); // no second new token
    expect(await live()).toBe(1);
    expect(await recoveredEvents()).toBe(1);
    expect(await reuseEvents()).toBe(0);
    expect((await refreshWith(refreshOf(r.first), newKey())).status).toBe(200); // still usable
  });

  // ------------------------------------------------------------------ different key
  it('different key, concurrent: the second request is a replay, the whole family is revoked and no usable token is left', async () => {
    const { token } = await signUp('ada@example.com');

    const r = await inOrder(
      () => refreshWith(token, newKey()),
      () => refreshWith(token, newKey()),
    );

    expect(r.first.status).toBe(200); // it did rotate...
    expect(r.second.status).toBe(401);
    expect(await live()).toBe(0); // ...but its new token was revoked with the family
    expect(await reuseEvents()).toBe(1); // counted before the check below, which is itself a replay
    expect((await refreshWith(refreshOf(r.first))).status).toBe(401);
  });

  // ------------------------------------------------------------------ missing key
  it('no key, concurrent: the second request is a replay, the whole family is revoked and no usable token is left', async () => {
    const { token } = await signUp('ada@example.com');

    const r = await inOrder(
      () => refreshWith(token),
      () => refreshWith(token),
    );

    expect(r.first.status).toBe(200);
    expect(r.second.status).toBe(401);
    expect(await live()).toBe(0);
    expect(await reuseEvents()).toBe(1); // counted before the check below, which is itself a replay
    expect((await refreshWith(refreshOf(r.first))).status).toBe(401);
  });

  it('a key first and none second (and the other way round) is a replay too', async () => {
    for (const [firstKey, secondKey] of [
      [newKey(), undefined],
      [undefined, newKey()],
    ] as const) {
      await resetDatabase(app);
      const { token } = await signUp('ada@example.com');
      const r = await inOrder(
        () => refreshWith(token, firstKey),
        () => refreshWith(token, secondKey),
      );
      expect([r.first.status, r.second.status]).toEqual([200, 401]);
      expect(await live()).toBe(0);
      expect(await reuseEvents()).toBe(1);
      jest.restoreAllMocks();
    }
  });

  // ------------------------------------------------------------------ replay concurrent with rotation
  describe('a replay of an old token while the owner rotates the current one', () => {
    async function twoGenerations() {
      const { token: t0 } = await signUp('ada@example.com');
      const s1 = refreshOf(await refreshWith(t0)); // t0 is now an old, used token
      return { t0, s1 };
    }

    it('rotation first: its new token is revoked by the replay that follows', async () => {
      const { t0, s1 } = await twoGenerations();

      const r = await inOrder(
        () => refreshWith(s1), // the owner rotates the current token
        () => refreshWith(t0), // someone replays the old one
      );

      expect(r.first.status).toBe(200);
      expect(r.second.status).toBe(401);
      expect(await live()).toBe(0); // the new token did not survive the revocation
      expect(await reuseEvents()).toBe(1); // counted before the check below, which is itself a replay
      expect((await refreshWith(refreshOf(r.first))).status).toBe(401);
    });

    it('replay first: the rotation that was waiting finds its token revoked and creates nothing', async () => {
      const { t0, s1 } = await twoGenerations();
      const before = await total();

      const r = await inOrder(
        () => refreshWith(t0),
        () => refreshWith(s1),
      );

      expect(r.first.status).toBe(401);
      expect(r.second.status).toBe(401);
      expect(await total()).toBe(before); // no new token was created
      expect(await live()).toBe(0);
    });
  });

  // ------------------------------------------------------------------ logout concurrent with refresh
  describe('logout while a refresh is in flight', () => {
    it('refresh first: its new token is revoked by the logout that follows', async () => {
      const { token } = await signUp('ada@example.com');

      const r = await inOrder(
        () => refreshWith(token),
        () => logoutWith(token),
      );

      expect(r.first.status).toBe(200);
      expect(r.second.status).toBe(204);
      expect(await live()).toBe(0);
      expect((await refreshWith(refreshOf(r.first))).status).toBe(401);
    });

    it('logout first: the refresh that was waiting is refused and creates nothing', async () => {
      const { token } = await signUp('ada@example.com');
      const before = await total();

      const r = await inOrder(
        () => logoutWith(token),
        () => refreshWith(token),
      );

      expect(r.first.status).toBe(204);
      expect(r.second.status).toBe(401);
      expect(await total()).toBe(before);
      expect(await live()).toBe(0);
    });
  });

  // ------------------------------------------------------------------ logout everywhere
  describe('logout everywhere (password change, deactivation) while a refresh is in flight', () => {
    it('refresh first: its new token is revoked as well', async () => {
      const email = 'ada@example.com';
      const { token, userId } = await signUp(email);
      await signInAgain(email); // a second device = a second family

      const r = await inOrder(
        () => refreshWith(token),
        () => tokens.revokeAllForUser(userId),
      );

      expect(r.first.status).toBe(200);
      expect(await live()).toBe(0);
      expect((await refreshWith(refreshOf(r.first))).status).toBe(401);
    });

    it('revocation first: the refresh that was waiting is refused and creates nothing', async () => {
      const email = 'ada@example.com';
      const { token, userId } = await signUp(email);
      await signInAgain(email);
      const before = await total();

      const r = await inOrder(
        () => tokens.revokeAllForUser(userId),
        () => refreshWith(token),
      );

      expect(r.second.status).toBe(401);
      expect(await total()).toBe(before);
      expect(await live()).toBe(0);
    });
  });

  // ------------------------------------------------------------------ invariant under real parallelism
  it('no interleaving of rotations, replays, logouts and logout-everywhere leaves a usable token or deadlocks', async () => {
    for (let round = 0; round < 12; round++) {
      await resetDatabase(app);
      const email = 'ada@example.com';
      const first = await signUp(email);
      const second = await signInAgain(email);
      const third = await signInAgain(email);
      // give the first family an old, used token to replay
      const usedOld = first.token;
      const current = refreshOf(await refreshWith(usedOld));

      const results = await Promise.allSettled([
        refreshWith(current, newKey()),
        refreshWith(second),
        refreshWith(third, newKey()),
        refreshWith(usedOld), // replay of the old token
        logoutWith(second),
        tokens.revokeAllForUser(first.userId),
        refreshWith(current, newKey()),
      ]);

      // nothing failed with a server error or a deadlock
      for (const result of results) {
        expect(result.status).toBe('fulfilled');
        if (result.status === 'fulfilled' && typeof result.value === 'object' && result.value) {
          const status = (result.value as request.Response).status;
          if (status !== undefined) expect([200, 204, 401]).toContain(status);
        }
      }
      // logout-everywhere ran, so nothing may still be usable, whatever the order was
      expect(await live()).toBe(0);
    }
  });
});
