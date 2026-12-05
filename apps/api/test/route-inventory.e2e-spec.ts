import { INestApplication, RequestMethod } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { OrganizationRole, Permission, roleHasPermission } from '@worksync/shared';
import request from 'supertest';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, World } from './project-helpers';

/**
 * ROUTE INVENTORY. Reads every route the running application really registers (not a list kept
 * by hand) together with the guards and permission it declares, then:
 *  1. checks the declared protection against explicit, reviewed lists of exceptions, so a new
 *     route that forgets its guard or permission fails here instead of shipping open;
 *  2. calls every route over HTTP as an anonymous caller, an outsider, a caller with a wrong CSRF
 *     header, and every role that lacks the route's permission.
 * Only calls that the guards must reject are sent to mutating routes, so nothing is changed.
 */

interface Route {
  method: string;
  path: string; // without the /api/v1 prefix, e.g. /organizations/:orgId/tasks/:taskId
  controller: string;
  membership: boolean;
  permission?: Permission;
  isPublic: boolean;
  skipCsrf: boolean;
}
const key = (r: Pick<Route, 'method' | 'path'>) => `${r.method} ${r.path}`;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function collectRoutes(app: INestApplication): Route[] {
  const routes: Route[] = [];
  for (const mod of app.get(ModulesContainer).values()) {
    for (const wrapper of mod.controllers.values()) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ctrl = wrapper.metatype as any;
      if (!ctrl) continue;
      const base: string = Reflect.getMetadata('path', ctrl) ?? '';
      const ctrlGuards: { name: string }[] = Reflect.getMetadata('__guards__', ctrl) ?? [];
      for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
        const handler = ctrl.prototype[name];
        if (typeof handler !== 'function' || name === 'constructor') continue;
        const method: number | undefined = Reflect.getMetadata('method', handler);
        if (method === undefined) continue;
        const sub: string = Reflect.getMetadata('path', handler) ?? '';
        const guards: { name: string }[] = [
          ...ctrlGuards,
          ...(Reflect.getMetadata('__guards__', handler) ?? []),
        ];
        routes.push({
          method: RequestMethod[method]!,
          path:
            '/' +
            [base, sub]
              .map((p) => p.replace(/^\/|\/$/g, ''))
              .filter(Boolean)
              .join('/'),
          controller: ctrl.name,
          membership: guards.some((g) => g.name === 'MembershipGuard'),
          permission:
            Reflect.getMetadata('requiredPermission', handler) ??
            Reflect.getMetadata('requiredPermission', ctrl),
          isPublic: !!(
            Reflect.getMetadata('isPublic', handler) ?? Reflect.getMetadata('isPublic', ctrl)
          ),
          skipCsrf: !!(
            Reflect.getMetadata('skipCsrf', handler) ?? Reflect.getMetadata('skipCsrf', ctrl)
          ),
        });
      }
    }
  }
  return routes.sort((a, b) => key(a).localeCompare(key(b)));
}

// ------------------------------------------------------------------ reviewed exceptions
/** Reachable without logging in. Each one proves itself another way, or carries nothing private. */
const PUBLIC_ROUTES = [
  'GET /health', // liveness
  'GET /health/ready', // readiness (database, Redis)
  'POST /auth/register', // creates an account; rate limited
  'POST /auth/login', // checks credentials; rate limited
  'POST /auth/refresh', // proves itself with the refresh cookie
  'POST /auth/logout', // clears cookies; harmless without a session
  'POST /webhooks/github/:repositoryId', // proves itself with an HMAC signature
];
/** Called by another server, so it cannot send our browser-only CSRF header. Signature instead. */
const CSRF_EXEMPT_ROUTES = ['POST /webhooks/github/:repositoryId'];

/** Logged in, but about the caller themself or an invitation, not about one organization. */
const USER_LEVEL_ROUTES = [
  'GET /auth/me',
  'GET /github/callback', // checks the signed state, the same person and the permission itself
  'GET /organizations', // the caller's own organizations
  'POST /organizations', // anyone may create their own organization
  'PATCH /users/me',
  'POST /users/me/deactivate',
  'POST /users/me/password',
  'POST /invitations/preview', // the token and the caller's e-mail are checked in the service
  'POST /invitations/accept',
  'POST /invitations/reject',
];

/**
 * Organization routes with no RequirePermission: every member may call them. What a member may
 * SEE inside (a private channel, a restricted document) is decided in the service and is tested in
 * the feature's own suite. Reads first, then the few mutations; each mutation acts only on the
 * caller's own membership or read state.
 */
const ANY_MEMBER_READS = [
  'GET /organizations/:orgId',
  'GET /organizations/:orgId/channels',
  'GET /organizations/:orgId/channels/:channelId',
  'GET /organizations/:orgId/channels/:channelId/members',
  'GET /organizations/:orgId/channels/:channelId/messages',
  'GET /organizations/:orgId/documents',
  'GET /organizations/:orgId/documents/:documentId',
  'GET /organizations/:orgId/documents/:documentId/comments',
  'GET /organizations/:orgId/documents/:documentId/grants',
  'GET /organizations/:orgId/documents/:documentId/versions',
  'GET /organizations/:orgId/documents/:documentId/versions/:versionId',
  'GET /organizations/:orgId/github',
  'GET /organizations/:orgId/members',
  'GET /organizations/:orgId/projects',
  'GET /organizations/:orgId/projects/:projectId',
  'GET /organizations/:orgId/projects/:projectId/activity',
  'GET /organizations/:orgId/projects/:projectId/labels',
  'GET /organizations/:orgId/projects/:projectId/members',
  'GET /organizations/:orgId/projects/:projectId/tasks',
  'GET /organizations/:orgId/sprints',
  'GET /organizations/:orgId/sprints/:sprintId',
  'GET /organizations/:orgId/sprints/:sprintId/history',
  'GET /organizations/:orgId/sprints/:sprintId/report',
  'GET /organizations/:orgId/sprints/:sprintId/stats',
  'GET /organizations/:orgId/sprints/velocity',
  'GET /organizations/:orgId/stats',
  'GET /organizations/:orgId/tasks',
  'GET /organizations/:orgId/tasks/:taskId',
  'GET /organizations/:orgId/tasks/:taskId/attachments/:attachmentId/download',
  'GET /organizations/:orgId/tasks/:taskId/comments',
  'GET /organizations/:orgId/tasks/:taskId/history',
  'GET /organizations/:orgId/workspaces',
  'GET /organizations/:orgId/workspaces/:workspaceId',
];
const ANY_MEMBER_MUTATIONS = [
  'POST /organizations/:orgId/channels/:channelId/leave', // the caller leaves a channel
  'POST /organizations/:orgId/channels/:channelId/read', // the caller's own read marker
  'POST /organizations/:orgId/leave', // the caller leaves the organization
];
/**
 * Mutating routes that need only content:read, because they change nothing shared: AI requests
 * only read (and write a content-free audit row), notifications and their preferences belong to
 * the caller.
 */
const READ_LEVEL_MUTATIONS = [
  'POST /organizations/:orgId/ai/risks',
  'POST /organizations/:orgId/ai/summaries',
  'POST /organizations/:orgId/notifications/:id/read',
  'POST /organizations/:orgId/notifications/read-all',
  'PUT /organizations/:orgId/notifications/preferences',
];

const ROLES = Object.values(OrganizationRole);
const VALID_UUID = '0190d0a0-0000-7000-8000-00000000dead';

describe('Route inventory (e2e)', () => {
  let app: INestApplication;
  let routes: Route[];
  let w: World;
  const asRole = () =>
    ({
      OWNER: w.owner,
      ADMIN: w.admin,
      PROJECT_MANAGER: w.pm,
      DEVELOPER: w.dev,
      MEMBER: w.member,
      VIEWER: w.viewer,
    }) as const;
  /** Fills every :param. The organization id is the real one; the rest are well-formed but unused. */
  const url = (r: Route, orgId = w.org.id) =>
    API + r.path.replace(':orgId', orgId).replace(/:[A-Za-z]+/g, VALID_UUID);

  beforeAll(async () => {
    app = await createTestApp();
    routes = collectRoutes(app);
    await resetDatabase(app);
    w = await buildWorld(app);
  });
  afterAll(async () => {
    await app.close();
  });

  // ============================================================ declared protection
  describe('what each route declares', () => {
    it('finds the routes (guards against an empty inventory passing everything)', () => {
      expect(routes.length).toBeGreaterThan(100);
      expect(new Set(routes.map(key)).size).toBe(routes.length);
    });

    it('allows exactly the reviewed public routes', () => {
      expect(
        routes
          .filter((r) => r.isPublic)
          .map(key)
          .sort(),
      ).toEqual([...PUBLIC_ROUTES].sort());
    });

    it('allows exactly the reviewed CSRF exemptions, and only on public, signed routes', () => {
      const exempt = routes.filter((r) => r.skipCsrf);
      expect(exempt.map(key).sort()).toEqual([...CSRF_EXEMPT_ROUTES].sort());
      expect(exempt.every((r) => r.isPublic && r.method === 'POST')).toBe(true);
    });

    it('puts every route with an organization id behind MembershipGuard, and nothing else', () => {
      const withOrg = routes.filter((r) => r.path.includes(':orgId'));
      expect(withOrg.filter((r) => !r.membership).map(key)).toEqual([]);
      expect(routes.filter((r) => r.membership && !r.path.includes(':orgId')).map(key)).toEqual([]);
    });

    it('lists every other private route as user-level, and nothing stale', () => {
      const other = routes
        .filter((r) => !r.isPublic && !r.membership)
        .map(key)
        .sort();
      expect(other).toEqual([...USER_LEVEL_ROUTES].sort());
    });

    it('gives every organization route a permission, except the reviewed any-member routes', () => {
      const org = routes.filter((r) => r.membership);
      const noPermission = org
        .filter((r) => !r.permission)
        .map(key)
        .sort();
      expect(noPermission).toEqual([...ANY_MEMBER_READS, ...ANY_MEMBER_MUTATIONS].sort());
    });

    it('keeps the any-member lists honest: reads are GET, mutations are the short reviewed list', () => {
      expect(ANY_MEMBER_READS.every((k) => k.startsWith('GET '))).toBe(true);
      expect(ANY_MEMBER_MUTATIONS.every((k) => !k.startsWith('GET '))).toBe(true);
      expect(ANY_MEMBER_MUTATIONS).toHaveLength(3);
    });

    it('never lets a mutating route be called with read access only, except the reviewed list', () => {
      const weak = routes
        .filter(
          (r) => r.membership && MUTATING.has(r.method) && r.permission === Permission.CONTENT_READ,
        )
        .map(key)
        .sort();
      expect(weak).toEqual([...READ_LEVEL_MUTATIONS].sort());
    });
  });

  // ============================================================ over HTTP
  describe('anonymous callers', () => {
    it('are refused (401) on every private route, even with the CSRF header', async () => {
      const bad: string[] = [];
      for (const r of routes.filter((x) => !x.isPublic)) {
        const agent = request(app.getHttpServer());
        const res = await agent[r.method.toLowerCase() as 'get'](url(r)).set(
          'X-Requested-With',
          'worksync',
        );
        if (res.status !== 401) bad.push(`${key(r)} -> ${res.status}`);
      }
      expect(bad).toEqual([]);
    });

    it('are refused (403) on every private mutating route without the CSRF header', async () => {
      const bad: string[] = [];
      for (const r of routes.filter((x) => !x.isPublic && MUTATING.has(x.method))) {
        const res = await request(app.getHttpServer())[r.method.toLowerCase() as 'post'](url(r));
        if (res.status !== 403) bad.push(`${key(r)} -> ${res.status}`);
      }
      expect(bad).toEqual([]);
    });

    it('can reach the public routes only as intended', async () => {
      const server = app.getHttpServer();
      expect((await request(server).get(`${API}/health`)).status).toBe(200);
      // the webhook needs no CSRF header, but still no signature -> refused for that reason
      const hook = await request(server).post(`${API}/webhooks/github/${VALID_UUID}`).send({});
      expect(hook.status).not.toBe(403);
      expect([400, 401, 404]).toContain(hook.status);
      // login does need the CSRF header
      expect((await request(server).post(`${API}/auth/login`).send({})).status).toBe(403);
    });
  });

  describe('a logged-in caller with a wrong CSRF header or a foreign origin', () => {
    it('is refused (403) on every private mutating route', async () => {
      const bad: string[] = [];
      for (const r of routes.filter((x) => !x.isPublic && MUTATING.has(x.method))) {
        const wrongHeader = await w.owner.b[r.method.toLowerCase() as 'post'](url(r)).set(
          'X-Requested-With',
          'something-else',
        );
        const foreign = await w.owner.b[r.method.toLowerCase() as 'post'](url(r)).set(
          'Origin',
          'https://evil.example',
        );
        if (wrongHeader.status !== 403) bad.push(`${key(r)} wrong header -> ${wrongHeader.status}`);
        if (foreign.status !== 403) bad.push(`${key(r)} foreign origin -> ${foreign.status}`);
      }
      expect(bad).toEqual([]);
    });
  });

  describe('someone who is not a member of the organization', () => {
    it('gets "Organization not found" (404) on every organization route, for every method', async () => {
      const bad: string[] = [];
      for (const r of routes.filter((x) => x.membership)) {
        const res = await w.outsider.b[r.method.toLowerCase() as 'get'](url(r));
        if (res.status !== 404 || res.body.message !== 'Organization not found') {
          bad.push(`${key(r)} -> ${res.status} ${JSON.stringify(res.body.message)}`);
        }
      }
      expect(bad).toEqual([]);
    });

    it('gets the same answer for an organization that does not exist at all', async () => {
      const real = await w.outsider.b.get(`${API}/organizations/${w.org.id}/tasks`);
      const fake = await w.outsider.b.get(`${API}/organizations/${VALID_UUID}/tasks`);
      expect([real.status, real.body.message]).toEqual([fake.status, fake.body.message]);
    });

    it('is refused a malformed organization id before anything else', async () => {
      const res = await w.owner.b.get(`${API}/organizations/not-a-uuid/tasks`);
      expect(res.status).toBe(400);
    });
  });

  describe('a member whose role lacks the route permission', () => {
    it('gets 403 on every route that needs more than their role has', async () => {
      const bad: string[] = [];
      let checked = 0;
      for (const r of routes.filter((x) => x.membership && x.permission)) {
        for (const role of ROLES) {
          if (roleHasPermission(role, r.permission!)) continue;
          checked += 1;
          const res = await asRole()[role].b[r.method.toLowerCase() as 'get'](url(r));
          if (res.status !== 403 || res.body.message !== 'You do not have permission to do this') {
            bad.push(`${key(r)} as ${role} -> ${res.status} ${JSON.stringify(res.body.message)}`);
          }
        }
      }
      expect(checked).toBeGreaterThan(150);
      expect(bad).toEqual([]);
    });

    it('is not blocked by the guard when the role does have the permission (safe reads only)', async () => {
      // Mutating routes are not sent here: with the right role they would really run.
      const bad: string[] = [];
      for (const r of routes.filter((x) => x.membership && x.method === 'GET')) {
        for (const role of ROLES) {
          if (r.permission && !roleHasPermission(role, r.permission)) continue;
          const res = await asRole()[role].b.get(url(r));
          if (
            res.status === 401 ||
            res.status === 403 ||
            res.body.message === 'Organization not found'
          ) {
            bad.push(`${key(r)} as ${role} -> ${res.status} ${JSON.stringify(res.body.message)}`);
          }
        }
      }
      expect(bad).toEqual([]);
    });
  });

  describe('a member of another organization using this one’s id', () => {
    it('cannot read this organization’s data even with a valid session of their own', async () => {
      const own = w.outsider.b;
      const mine = await own.get(`${API}/organizations/${w.otherOrg.id}/projects`);
      expect(mine.status).toBe(200);
      const theirs = await own.get(`${API}/organizations/${w.org.id}/projects`);
      expect(theirs.status).toBe(404);
    });
  });
});
