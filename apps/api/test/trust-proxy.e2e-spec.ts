import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type * as Helpers from './helpers';
import type * as PrismaModule from '../src/prisma/prisma.service';
import { STRONG_PASSWORD } from './helpers';

// This file turns rate limiting ON (the other test files leave it off).
process.env.THROTTLE_DISABLED = 'false';

/**
 * Behind a reverse proxy (the production web container) every request reaches the API from the
 * proxy's address. TRUST_PROXY says how many proxies to believe, so that the rate limit and the
 * audit log use the real client address (X-Forwarded-For), and only that many.
 */
describe('TRUST_PROXY (e2e)', () => {
  let app: INestApplication | undefined;

  /**
   * The settings are validated once, when the application module is first loaded, so each case
   * loads a fresh copy of the application with the setting it wants (unset = the default).
   */
  async function boot(trustProxy: string | undefined) {
    await app?.close();
    if (trustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = trustProxy;
    jest.resetModules();
    const helpers = jest.requireActual<typeof Helpers>('./helpers');
    const { PrismaService } = jest.requireActual<typeof PrismaModule>(
      '../src/prisma/prisma.service',
    );
    const created = await helpers.createTestApp();
    app = created;
    return { app: created, prisma: created.get(PrismaService), reset: helpers.resetDatabase };
  }

  afterEach(async () => {
    await app?.close();
    app = undefined;
    delete process.env.TRUST_PROXY;
  });

  const attempt = (a: INestApplication, forwardedFor: string) =>
    request(a.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Requested-With', 'worksync')
      .set('X-Forwarded-For', forwardedFor)
      .send({ email: 'victim@example.com', password: 'GuessNumber1' });

  async function exhaust(a: INestApplication, forwardedFor: string): Promise<number[]> {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await attempt(a, forwardedFor)).status);
    return statuses;
  }

  it('off (the default): the forwarded address is ignored, so everyone shares one limit', async () => {
    const { app } = await boot(undefined);
    const first = await exhaust(app, '203.0.113.1');
    expect(first.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(first[10]).toBe(429);
    // a different "client" is counted as the same peer, so it is blocked too
    expect((await attempt(app, '203.0.113.2')).status).toBe(429);
  });

  it('on (one proxy): each real client address has its own limit', async () => {
    const { app } = await boot('1');
    const first = await exhaust(app, '203.0.113.1');
    expect(first[10]).toBe(429);
    expect((await attempt(app, '203.0.113.2')).status).toBe(401); // another person, own counter
  });

  it('on: addresses a client puts in front of the proxy do not give it a fresh limit', async () => {
    const { app } = await boot('1');
    expect((await exhaust(app, '203.0.113.1'))[10]).toBe(429);
    // the proxy appends the real address; one proxy is trusted, so only the last entry counts
    expect((await attempt(app, '9.9.9.9, 203.0.113.1')).status).toBe(429);
    expect((await attempt(app, '8.8.8.8, 7.7.7.7, 203.0.113.1')).status).toBe(429);
  });

  it('on: the audit log records the real client address, and off it records the proxy', async () => {
    const register = (a: INestApplication) =>
      request(a.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Requested-With', 'worksync')
        .set('X-Forwarded-For', '198.51.100.7')
        .send({ name: 'Ada', email: 'ada@example.com', password: STRONG_PASSWORD });

    const on = await boot('1');
    await on.reset(on.app);
    await register(on.app);
    const row = await on.prisma.auditLog.findFirst({ where: { action: 'auth.registered' } });
    expect(row?.ip).toBe('198.51.100.7');

    const off = await boot(undefined);
    await off.reset(off.app);
    await register(off.app);
    const plain = await off.prisma.auditLog.findFirst({ where: { action: 'auth.registered' } });
    expect(plain?.ip).not.toBe('198.51.100.7');
    expect(plain?.ip).toMatch(/127\.0\.0\.1|::1/);
  });
});
