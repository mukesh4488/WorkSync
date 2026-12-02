import { Controller, Delete, Get, INestApplication, Req, UseGuards } from '@nestjs/common';
import { Permission } from '@worksync/shared';
import { MembershipGuard } from '../src/authz/membership.guard';
import { RequirePermission } from '../src/authz/require-permission.decorator';
import type { AuthenticatedRequest } from '../src/common/authenticated-request';
import { PrismaService } from '../src/prisma/prisma.service';
import { browser, createTestApp, registerUser, resetDatabase } from './helpers';

/**
 * Organization routes arrive in Phase 4. To prove the guard works NOW, this test
 * mounts two throw-away routes that are protected exactly the way real ones will be.
 */
@Controller('test-orgs/:orgId')
@UseGuards(MembershipGuard)
class TestOrgController {
  @Get('data')
  read(@Req() req: AuthenticatedRequest) {
    return { organizationId: req.membership?.organizationId, role: req.membership?.role };
  }

  @RequirePermission(Permission.MEMBER_MANAGE)
  @Delete('members')
  manage() {
    return { ok: true };
  }
}

describe('Tenant isolation and role checks (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createTestApp([TestOrgController]);
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDatabase(app);
  });

  async function setup() {
    const alice = browser(app);
    const bob = browser(app);
    const viewer = browser(app);
    const aliceUser = await registerUser(alice, 'alice@example.com', 'Alice');
    const bobUser = await registerUser(bob, 'bob@example.com', 'Bob');
    const viewerUser = await registerUser(viewer, 'viewer@example.com', 'Vera');

    const org1 = await prisma.organization.create({
      data: { name: 'Acme', slug: 'acme', ownerId: aliceUser.id },
    });
    const org2 = await prisma.organization.create({
      data: { name: 'Globex', slug: 'globex', ownerId: bobUser.id },
    });
    await prisma.organizationMember.createMany({
      data: [
        { organizationId: org1.id, userId: aliceUser.id, role: 'ADMIN' },
        { organizationId: org1.id, userId: viewerUser.id, role: 'VIEWER' },
        { organizationId: org2.id, userId: bobUser.id, role: 'OWNER' },
      ],
    });
    return { alice, bob, viewer, org1, org2 };
  }

  it('lets a member read their own organization', async () => {
    const { alice, org1 } = await setup();
    const res = await alice.get(`/api/v1/test-orgs/${org1.id}/data`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ organizationId: org1.id, role: 'ADMIN' });
  });

  it("hides another organization's existence from outsiders (404, not 403)", async () => {
    const { bob, alice, org1, org2 } = await setup();
    expect((await bob.get(`/api/v1/test-orgs/${org1.id}/data`)).status).toBe(404);
    expect((await alice.get(`/api/v1/test-orgs/${org2.id}/data`)).status).toBe(404);
  });

  it('blocks outsiders from privileged actions too', async () => {
    const { bob, org1 } = await setup();
    expect((await bob.delete(`/api/v1/test-orgs/${org1.id}/members`)).status).toBe(404);
  });

  it('enforces roles: a Viewer can read but not manage members', async () => {
    const { viewer, alice, org1 } = await setup();
    expect((await viewer.get(`/api/v1/test-orgs/${org1.id}/data`)).status).toBe(200);
    expect((await viewer.delete(`/api/v1/test-orgs/${org1.id}/members`)).status).toBe(403);
    expect((await alice.delete(`/api/v1/test-orgs/${org1.id}/members`)).status).toBe(200);
  });

  it('rejects a malformed organization id', async () => {
    const { alice } = await setup();
    expect((await alice.get('/api/v1/test-orgs/not-a-uuid/data')).status).toBe(400);
  });

  it('requires login before any membership check', async () => {
    const { org1 } = await setup();
    expect((await browser(app).get(`/api/v1/test-orgs/${org1.id}/data`)).status).toBe(401);
  });
});
