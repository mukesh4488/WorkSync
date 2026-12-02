import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { browser, createTestApp, resetDatabase } from './helpers';
import { addMember, createOrg, newUser, STRONG_PASSWORD, TestUser } from './org-helpers';

const API = '/api/v1';

describe('Organizations (e2e)', () => {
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

  /** An organization with one member of every role, plus an unrelated outsider with their own organization. */
  async function world() {
    const owner = await newUser(app, 'olivia');
    const admin = await newUser(app, 'adam');
    const pm = await newUser(app, 'priya');
    const dev = await newUser(app, 'dev');
    const member = await newUser(app, 'mia');
    const viewer = await newUser(app, 'vera');
    const outsider = await newUser(app, 'olga');
    const org = await createOrg(owner, 'Acme Corp');
    await addMember(app, org.id, admin, 'ADMIN');
    await addMember(app, org.id, pm, 'PROJECT_MANAGER');
    await addMember(app, org.id, dev, 'DEVELOPER');
    await addMember(app, org.id, member, 'MEMBER');
    await addMember(app, org.id, viewer, 'VIEWER');
    const otherOrg = await createOrg(outsider, 'Globex');
    const workspace = await prisma.workspace.findFirstOrThrow({
      where: { organizationId: org.id },
    });
    return { owner, admin, pm, dev, member, viewer, outsider, org, otherOrg, workspace };
  }

  const roleOf = async (orgId: string, user: TestUser) =>
    (
      await prisma.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId: orgId, userId: user.id } },
      })
    )?.role;

  // =============================================================== basics
  describe('creating and listing', () => {
    it('creates an organization, makes the creator Owner and adds a default workspace', async () => {
      const olivia = await newUser(app, 'olivia');
      const res = await olivia.b.post(`${API}/organizations`).send({ name: 'Acme Corp' });
      expect(res.status).toBe(201);
      expect(res.body.organization).toMatchObject({
        name: 'Acme Corp',
        slug: 'acme-corp',
        role: 'OWNER',
      });

      const workspaces = await prisma.workspace.findMany({
        where: { organizationId: res.body.organization.id },
      });
      expect(workspaces.map((w) => w.name)).toEqual(['General']);
      const members = await prisma.organizationMember.findMany();
      expect(members).toHaveLength(1);
      expect(members[0]).toMatchObject({ userId: olivia.id, role: 'OWNER' });
    });

    it('gives organizations with the same name different addresses', async () => {
      const a = await newUser(app, 'olivia');
      const b = await newUser(app, 'oscar');
      const first = await createOrg(a, 'Acme');
      const second = await createOrg(b, 'Acme');
      expect(first.slug).toBe('acme');
      expect(second.slug).not.toBe('acme');
      expect(second.slug).toMatch(/^acme-[a-z0-9]{4}$/);
    });

    it('makes slugs safe even when the name contains markup or path characters', async () => {
      const a = await newUser(app, 'olivia');
      const org = await createOrg(a, '../<img src=x onerror=alert(1)>');
      expect(org.slug).toMatch(/^[a-z0-9-]+$/);
    });

    it('rejects an empty or one-letter name', async () => {
      const a = await newUser(app, 'olivia');
      expect((await a.b.post(`${API}/organizations`).send({ name: 'A' })).status).toBe(400);
      expect((await a.b.post(`${API}/organizations`).send({})).status).toBe(400);
    });

    it('lists only the organizations the user belongs to', async () => {
      const { owner, outsider } = await world();
      const mine = await owner.b.get(`${API}/organizations`);
      expect(mine.body.organizations.map((o: { name: string }) => o.name)).toEqual(['Acme Corp']);
      const theirs = await outsider.b.get(`${API}/organizations`);
      expect(theirs.body.organizations.map((o: { name: string }) => o.name)).toEqual(['Globex']);
    });

    it('requires login', async () => {
      const { org } = await world();
      const anon = browser(app);
      expect((await anon.get(`${API}/organizations`)).status).toBe(401);
      expect((await anon.get(`${API}/organizations/${org.id}`)).status).toBe(401);
    });

    it('shows organization details with counts', async () => {
      const { owner, org } = await world();
      const res = await owner.b.get(`${API}/organizations/${org.id}`);
      expect(res.status).toBe(200);
      expect(res.body.organization).toMatchObject({
        memberCount: 6,
        workspaceCount: 1,
        role: 'OWNER',
      });
    });
  });

  // ========================================================= tenant isolation
  describe('tenant isolation: an outsider can reach NOTHING in another organization', () => {
    it.each([
      ['GET', '', undefined],
      ['PATCH', '', { name: 'Hacked' }],
      ['DELETE', '', { confirmName: 'Acme Corp', password: STRONG_PASSWORD }],
      [
        'POST',
        '/transfer-ownership',
        { userId: '00000000-0000-4000-8000-000000000000', password: STRONG_PASSWORD },
      ],
      ['POST', '/leave', undefined],
      ['GET', '/members', undefined],
      ['PATCH', '/members/00000000-0000-4000-8000-000000000000', { role: 'VIEWER' }],
      ['DELETE', '/members/00000000-0000-4000-8000-000000000000', undefined],
      ['GET', '/invitations', undefined],
      ['POST', '/invitations', { email: 'x@example.com', role: 'MEMBER' }],
      ['DELETE', '/invitations/00000000-0000-4000-8000-000000000000', undefined],
      ['GET', '/workspaces', undefined],
      ['GET', '/workspaces/00000000-0000-4000-8000-000000000000', undefined],
      ['POST', '/workspaces', { name: 'Evil' }],
      ['PATCH', '/workspaces/00000000-0000-4000-8000-000000000000', { name: 'Evil' }],
      ['DELETE', '/workspaces/00000000-0000-4000-8000-000000000000', undefined],
    ] as const)('%s /organizations/:id%s -> 404', async (method, suffix, body) => {
      const { outsider, org } = await world();
      const url = `${API}/organizations/${org.id}${suffix}`;
      const req = outsider.b[method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete'](url);
      const res = await (body ? req.send(body) : req);
      expect(res.status).toBe(404);
    });

    it('leaves the data untouched after those attempts', async () => {
      const { outsider, org } = await world();
      await outsider.b.patch(`${API}/organizations/${org.id}`).send({ name: 'Hacked' });
      await outsider.b
        .delete(`${API}/organizations/${org.id}`)
        .send({ confirmName: 'Acme Corp', password: STRONG_PASSWORD });
      const stored = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
      expect(stored.name).toBe('Acme Corp');
    });
  });

  // ================================================================ updating
  describe('editing an organization', () => {
    it('lets Owner and Admin rename it, but nobody below Admin', async () => {
      const { owner, admin, pm, dev, member, viewer, org } = await world();
      expect(
        (await owner.b.patch(`${API}/organizations/${org.id}`).send({ name: 'Acme 2' })).status,
      ).toBe(200);
      expect(
        (await admin.b.patch(`${API}/organizations/${org.id}`).send({ name: 'Acme 3' })).status,
      ).toBe(200);
      for (const u of [pm, dev, member, viewer]) {
        expect(
          (await u.b.patch(`${API}/organizations/${org.id}`).send({ name: 'Nope' })).status,
        ).toBe(403);
      }
      const stored = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
      expect(stored.name).toBe('Acme 3');
      expect(stored.slug).toBe('acme-corp'); // the address never changes
    });

    it('refuses to change protected fields (owner, slug)', async () => {
      const { owner, admin, org } = await world();
      for (const body of [
        { ownerId: admin.id },
        { slug: 'x' },
        { name: 'Ok', ownerId: admin.id },
      ]) {
        expect((await owner.b.patch(`${API}/organizations/${org.id}`).send(body)).status).toBe(400);
      }
      const stored = await prisma.organization.findUniqueOrThrow({ where: { id: org.id } });
      expect(stored.ownerId).toBe(owner.id);
    });
  });

  // ================================================================= deleting
  describe('deleting an organization (safeguards)', () => {
    it('is Owner-only', async () => {
      const { admin, pm, org } = await world();
      for (const u of [admin, pm]) {
        const res = await u.b
          .delete(`${API}/organizations/${org.id}`)
          .send({ confirmName: 'Acme Corp', password: STRONG_PASSWORD });
        expect(res.status).toBe(403);
      }
      expect(await prisma.organization.count({ where: { id: org.id } })).toBe(1);
    });

    it('requires the exact organization name', async () => {
      const { owner, org } = await world();
      const res = await owner.b
        .delete(`${API}/organizations/${org.id}`)
        .send({ confirmName: 'acme corp', password: STRONG_PASSWORD });
      expect(res.status).toBe(400);
      expect(res.body.details[0].field).toBe('confirmName');
      expect(await prisma.organization.count({ where: { id: org.id } })).toBe(1);
    });

    it('requires the Owner’s password', async () => {
      const { owner, org } = await world();
      const res = await owner.b
        .delete(`${API}/organizations/${org.id}`)
        .send({ confirmName: 'Acme Corp', password: 'WrongPassword1' });
      expect(res.status).toBe(401);
      expect(await prisma.organization.count({ where: { id: org.id } })).toBe(1);
    });

    it('deletes everything inside it, keeps other organizations, and keeps an audit trail', async () => {
      const { owner, org, otherOrg } = await world();
      const res = await owner.b
        .delete(`${API}/organizations/${org.id}`)
        .send({ confirmName: 'Acme Corp', password: STRONG_PASSWORD });
      expect(res.status).toBe(204);

      expect(await prisma.organization.count({ where: { id: org.id } })).toBe(0);
      expect(await prisma.organizationMember.count({ where: { organizationId: org.id } })).toBe(0);
      expect(await prisma.workspace.count({ where: { organizationId: org.id } })).toBe(0);
      expect(await prisma.organization.count({ where: { id: otherOrg.id } })).toBe(1);

      const log = await prisma.auditLog.findFirst({ where: { action: 'org.deleted' } });
      expect(log).toMatchObject({ actorId: owner.id, targetId: org.id });
      expect(log?.metadata).toMatchObject({ name: 'Acme Corp' });
      expect((await owner.b.get(`${API}/organizations/${org.id}`)).status).toBe(404);
    });
  });

  // ============================================================== ownership
  describe('transferring ownership', () => {
    it('is Owner-only', async () => {
      const { admin, dev, org } = await world();
      const res = await admin.b
        .post(`${API}/organizations/${org.id}/transfer-ownership`)
        .send({ userId: dev.id, password: STRONG_PASSWORD });
      expect(res.status).toBe(403);
    });

    it('refuses bad requests: yourself, a non-member, a wrong password', async () => {
      const { owner, outsider, admin, org } = await world();
      const url = `${API}/organizations/${org.id}/transfer-ownership`;
      expect(
        (await owner.b.post(url).send({ userId: owner.id, password: STRONG_PASSWORD })).status,
      ).toBe(400);
      expect(
        (await owner.b.post(url).send({ userId: outsider.id, password: STRONG_PASSWORD })).status,
      ).toBe(400);
      expect(
        (await owner.b.post(url).send({ userId: admin.id, password: 'WrongPassword1' })).status,
      ).toBe(401);
      expect(await roleOf(org.id, owner)).toBe('OWNER');
    });

    it('moves ownership: new Owner, old Owner becomes Admin and loses owner powers', async () => {
      const { owner, admin, org } = await world();
      const res = await owner.b
        .post(`${API}/organizations/${org.id}/transfer-ownership`)
        .send({ userId: admin.id, password: STRONG_PASSWORD });
      expect(res.status).toBe(204);

      expect(await roleOf(org.id, admin)).toBe('OWNER');
      expect(await roleOf(org.id, owner)).toBe('ADMIN');
      expect((await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).ownerId).toBe(
        admin.id,
      );

      // The former Owner can no longer delete the organization.
      const del = await owner.b
        .delete(`${API}/organizations/${org.id}`)
        .send({ confirmName: 'Acme Corp', password: STRONG_PASSWORD });
      expect(del.status).toBe(403);
      expect(await prisma.auditLog.count({ where: { action: 'org.ownership_transferred' } })).toBe(
        1,
      );
    });
  });

  // ================================================================== leaving
  describe('leaving and account safeguards', () => {
    it('lets a member leave, but not the Owner', async () => {
      const { owner, member, org } = await world();
      expect((await member.b.post(`${API}/organizations/${org.id}/leave`)).status).toBe(204);
      expect(await roleOf(org.id, member)).toBeUndefined();
      expect((await member.b.get(`${API}/organizations/${org.id}`)).status).toBe(404);
      expect((await owner.b.post(`${API}/organizations/${org.id}/leave`)).status).toBe(409);
    });

    it('blocks account deactivation while the user still owns an organization', async () => {
      const { owner, org } = await world();
      const blocked = await owner.b
        .post(`${API}/users/me/deactivate`)
        .send({ password: STRONG_PASSWORD });
      expect(blocked.status).toBe(409);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).isActive).toBe(
        true,
      );

      await owner.b
        .delete(`${API}/organizations/${org.id}`)
        .send({ confirmName: 'Acme Corp', password: STRONG_PASSWORD });
      expect(
        (await owner.b.post(`${API}/users/me/deactivate`).send({ password: STRONG_PASSWORD }))
          .status,
      ).toBe(204);
    });
  });

  // ================================================================= members
  describe('members and roles', () => {
    it('lists members without any secrets', async () => {
      const { viewer, org } = await world();
      const res = await viewer.b.get(`${API}/organizations/${org.id}/members`);
      expect(res.status).toBe(200);
      expect(res.body.members).toHaveLength(6);
      expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|argon2/i);
      expect(res.body.members[0]).toHaveProperty('email');
    });

    it('lets the Owner change roles below Owner', async () => {
      const { owner, dev, org } = await world();
      const res = await owner.b
        .patch(`${API}/organizations/${org.id}/members/${dev.id}`)
        .send({ role: 'PROJECT_MANAGER' });
      expect(res.status).toBe(200);
      expect(res.body.member.role).toBe('PROJECT_MANAGER');
      expect(await prisma.auditLog.count({ where: { action: 'member.role_changed' } })).toBe(1);
    });

    it('stops privilege escalation by an Admin', async () => {
      const { admin, owner, dev, pm, org } = await world();
      const patch = (u: TestUser, target: TestUser, role: string) =>
        u.b.patch(`${API}/organizations/${org.id}/members/${target.id}`).send({ role });

      expect((await patch(admin, dev, 'ADMIN')).status).toBe(403); // cannot create another Admin
      expect((await patch(admin, owner, 'VIEWER')).status).toBe(403); // cannot demote the Owner
      expect((await patch(admin, dev, 'OWNER')).status).toBe(400); // OWNER is never assignable
      expect((await patch(admin, pm, 'VIEWER')).status).toBe(200); // but can manage lower roles
      expect(await roleOf(org.id, dev)).toBe('DEVELOPER');
      expect(await roleOf(org.id, owner)).toBe('OWNER');
    });

    it('stops an Admin changing another Admin', async () => {
      const { admin, org } = await world();
      const admin2 = await newUser(app, 'adrian');
      await addMember(app, org.id, admin2, 'ADMIN');
      const res = await admin.b
        .patch(`${API}/organizations/${org.id}/members/${admin2.id}`)
        .send({ role: 'VIEWER' });
      expect(res.status).toBe(403);
      expect(
        (await admin.b.delete(`${API}/organizations/${org.id}/members/${admin2.id}`)).status,
      ).toBe(403);
    });

    it('stops members without permission and self-promotion', async () => {
      const { dev, member, admin, org } = await world();
      expect(
        (
          await dev.b
            .patch(`${API}/organizations/${org.id}/members/${member.id}`)
            .send({ role: 'VIEWER' })
        ).status,
      ).toBe(403);
      expect(
        (
          await member.b
            .patch(`${API}/organizations/${org.id}/members/${member.id}`)
            .send({ role: 'ADMIN' })
        ).status,
      ).toBe(403);
      expect(
        (
          await admin.b
            .patch(`${API}/organizations/${org.id}/members/${admin.id}`)
            .send({ role: 'VIEWER' })
        ).status,
      ).toBe(400);
    });

    it('cannot target someone from another organization', async () => {
      const { admin, outsider, org } = await world();
      const res = await admin.b
        .patch(`${API}/organizations/${org.id}/members/${outsider.id}`)
        .send({ role: 'VIEWER' });
      expect(res.status).toBe(404);
    });

    it('removes members with the same rank rules, and removed users lose access', async () => {
      const { admin, owner, dev, org } = await world();
      expect(
        (await admin.b.delete(`${API}/organizations/${org.id}/members/${owner.id}`)).status,
      ).toBe(403);
      expect(
        (await admin.b.delete(`${API}/organizations/${org.id}/members/${admin.id}`)).status,
      ).toBe(400);
      expect(
        (await admin.b.delete(`${API}/organizations/${org.id}/members/${dev.id}`)).status,
      ).toBe(204);
      expect((await dev.b.get(`${API}/organizations/${org.id}`)).status).toBe(404);
      expect(await prisma.auditLog.count({ where: { action: 'member.removed' } })).toBe(1);
    });

    it('rejects malformed user ids', async () => {
      const { owner, org } = await world();
      expect(
        (await owner.b.delete(`${API}/organizations/${org.id}/members/not-a-uuid`)).status,
      ).toBe(400);
    });
  });

  // ============================================================= invitations
  describe('invitations', () => {
    const invite = (u: TestUser, orgId: string, email: string, role = 'MEMBER') =>
      u.b.post(`${API}/organizations/${orgId}/invitations`).send({ email, role });

    it('creates an invitation, shows the secret once and stores only its hash', async () => {
      const { owner, org } = await world();
      const res = await invite(owner, org.id, 'New.Person@Example.com', 'DEVELOPER');
      expect(res.status).toBe(201);
      expect(res.body.invitation).toMatchObject({
        email: 'new.person@example.com',
        role: 'DEVELOPER',
        status: 'PENDING',
      });
      const token = res.body.invitation.token as string;
      expect(token.length).toBeGreaterThanOrEqual(40);

      const stored = await prisma.invitation.findFirstOrThrow();
      expect(stored.tokenHash).not.toBe(token);
      expect(JSON.stringify(stored)).not.toContain(token);

      const list = await owner.b.get(`${API}/organizations/${org.id}/invitations`);
      expect(list.body.invitations).toHaveLength(1);
      expect(JSON.stringify(list.body)).not.toContain(token); // never shown again
    });

    it('only Owner/Admin may invite, and only to lower roles', async () => {
      const { owner, admin, pm, member, org } = await world();
      expect((await invite(pm, org.id, 'a@example.com')).status).toBe(403);
      expect((await invite(member, org.id, 'b@example.com')).status).toBe(403);
      expect((await invite(admin, org.id, 'c@example.com', 'ADMIN')).status).toBe(403);
      expect((await invite(admin, org.id, 'd@example.com', 'VIEWER')).status).toBe(201);
      expect((await invite(owner, org.id, 'e@example.com', 'ADMIN')).status).toBe(201);
      expect((await invite(owner, org.id, 'f@example.com', 'OWNER')).status).toBe(400);
    });

    it('refuses existing members and duplicate pending invitations', async () => {
      const { owner, dev, org } = await world();
      expect((await invite(owner, org.id, dev.email)).status).toBe(409);
      expect((await invite(owner, org.id, 'new@example.com')).status).toBe(201);
      expect((await invite(owner, org.id, 'NEW@example.com')).status).toBe(409);
    });

    it('rejects invalid emails', async () => {
      const { owner, org } = await world();
      expect((await invite(owner, org.id, 'not-an-email')).status).toBe(400);
    });

    it('lets the invited person preview and accept, exactly once', async () => {
      const { owner, org } = await world();
      const token = (await invite(owner, org.id, 'nina@example.com', 'DEVELOPER')).body.invitation
        .token;
      const nina = await newUser(app, 'nina');

      const preview = await nina.b.post(`${API}/invitations/preview`).send({ token });
      expect(preview.status).toBe(200);
      expect(preview.body.invitation).toMatchObject({
        organizationName: 'Acme Corp',
        role: 'DEVELOPER',
        emailMatches: true,
        invitedByName: 'Olivia',
      });

      const accepted = await nina.b.post(`${API}/invitations/accept`).send({ token });
      expect(accepted.status).toBe(200);
      expect(accepted.body.organization).toMatchObject({ slug: 'acme-corp', role: 'DEVELOPER' });
      expect(await roleOf(org.id, nina)).toBe('DEVELOPER');
      expect((await nina.b.get(`${API}/organizations/${org.id}`)).status).toBe(200);

      // The link is now dead.
      expect((await nina.b.post(`${API}/invitations/accept`).send({ token })).status).toBe(404);
      expect((await nina.b.post(`${API}/invitations/preview`).send({ token })).status).toBe(404);
      expect(await prisma.auditLog.count({ where: { action: 'invitation.accepted' } })).toBe(1);
    });

    it('does not let a different account use the link, even with the secret', async () => {
      const { owner, org, outsider } = await world();
      const token = (await invite(owner, org.id, 'nina@example.com')).body.invitation.token;

      const preview = await outsider.b.post(`${API}/invitations/preview`).send({ token });
      expect(preview.body.invitation.emailMatches).toBe(false);
      expect((await outsider.b.post(`${API}/invitations/accept`).send({ token })).status).toBe(403);
      expect((await outsider.b.post(`${API}/invitations/reject`).send({ token })).status).toBe(403);
      expect(await roleOf(org.id, outsider)).toBeUndefined();
      // ...and the invitation still works for the right person.
      const nina = await newUser(app, 'nina');
      expect((await nina.b.post(`${API}/invitations/accept`).send({ token })).status).toBe(200);
    });

    it('rejects unknown, malformed and expired tokens the same way', async () => {
      const { owner, org } = await world();
      const nina = await newUser(app, 'nina');
      const fake = 'A'.repeat(43);
      expect((await nina.b.post(`${API}/invitations/accept`).send({ token: fake })).status).toBe(
        404,
      );
      expect((await nina.b.post(`${API}/invitations/accept`).send({ token: 'short' })).status).toBe(
        400,
      );
      expect((await nina.b.post(`${API}/invitations/accept`).send({})).status).toBe(400);

      const token = (await invite(owner, org.id, 'nina@example.com')).body.invitation.token;
      await prisma.invitation.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await nina.b.post(`${API}/invitations/accept`).send({ token })).status).toBe(404);
      const list = await owner.b.get(`${API}/organizations/${org.id}/invitations`);
      expect(list.body.invitations).toHaveLength(0);
      // An expired invitation no longer blocks a fresh one.
      expect((await invite(owner, org.id, 'nina@example.com')).status).toBe(201);
    });

    it('lets the invited person decline', async () => {
      const { owner, org } = await world();
      const token = (await invite(owner, org.id, 'nina@example.com')).body.invitation.token;
      const nina = await newUser(app, 'nina');
      expect((await nina.b.post(`${API}/invitations/reject`).send({ token })).status).toBe(204);
      expect((await prisma.invitation.findFirstOrThrow()).status).toBe('REJECTED');
      expect((await nina.b.post(`${API}/invitations/accept`).send({ token })).status).toBe(404);
      expect(await roleOf(org.id, nina)).toBeUndefined();
    });

    it('lets Owner/Admin revoke, and a revoked link stops working', async () => {
      const { owner, admin, org } = await world();
      const created = (await invite(owner, org.id, 'nina@example.com')).body.invitation;
      expect(
        (await admin.b.delete(`${API}/organizations/${org.id}/invitations/${created.id}`)).status,
      ).toBe(204);
      const nina = await newUser(app, 'nina');
      expect(
        (await nina.b.post(`${API}/invitations/accept`).send({ token: created.token })).status,
      ).toBe(404);
      expect(
        (await owner.b.delete(`${API}/organizations/${org.id}/invitations/${created.id}`)).status,
      ).toBe(409);
    });

    it('cannot revoke another organization’s invitation by guessing its id', async () => {
      const { owner, org, outsider, otherOrg } = await world();
      const created = (await invite(owner, org.id, 'nina@example.com')).body.invitation;
      const res = await outsider.b.delete(
        `${API}/organizations/${otherOrg.id}/invitations/${created.id}`,
      );
      expect(res.status).toBe(404);
      expect(
        (await prisma.invitation.findUniqueOrThrow({ where: { id: created.id } })).status,
      ).toBe('PENDING');
    });

    it('lets only one of two simultaneous accepts win', async () => {
      const { owner, org } = await world();
      const token = (await invite(owner, org.id, 'nina@example.com')).body.invitation.token;
      const nina = await newUser(app, 'nina');
      const results = await Promise.all([
        nina.b.post(`${API}/invitations/accept`).send({ token }),
        nina.b.post(`${API}/invitations/accept`).send({ token }),
        nina.b.post(`${API}/invitations/accept`).send({ token }),
      ]);
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(await prisma.organizationMember.count({ where: { userId: nina.id } })).toBe(1);
    });
  });

  // ============================================================== workspaces
  describe('workspaces', () => {
    it('lets every member list and read workspaces', async () => {
      const { viewer, org, workspace } = await world();
      const list = await viewer.b.get(`${API}/organizations/${org.id}/workspaces`);
      expect(list.body.workspaces.map((w: { name: string }) => w.name)).toEqual(['General']);
      expect(
        (await viewer.b.get(`${API}/organizations/${org.id}/workspaces/${workspace.id}`)).status,
      ).toBe(200);
    });

    it('lets only Owner/Admin create, edit and delete', async () => {
      const { owner, admin, pm, dev, org, workspace } = await world();
      const base = `${API}/organizations/${org.id}/workspaces`;
      for (const u of [pm, dev]) {
        expect((await u.b.post(base).send({ name: 'Nope' })).status).toBe(403);
        expect((await u.b.patch(`${base}/${workspace.id}`).send({ name: 'Nope' })).status).toBe(
          403,
        );
        expect((await u.b.delete(`${base}/${workspace.id}`)).status).toBe(403);
      }
      expect(
        (await admin.b.post(base).send({ name: 'Platform', description: 'Core team' })).status,
      ).toBe(201);
      expect(
        (await owner.b.patch(`${base}/${workspace.id}`).send({ name: 'Main', description: null }))
          .status,
      ).toBe(200);
    });

    it('creates unique addresses for duplicate names', async () => {
      const { owner, org } = await world();
      const base = `${API}/organizations/${org.id}/workspaces`;
      const a = await owner.b.post(base).send({ name: 'Platform' });
      const b = await owner.b.post(base).send({ name: 'Platform' });
      expect(a.body.workspace.slug).toBe('platform');
      expect(b.body.workspace.slug).toMatch(/^platform-[a-z0-9]{4}$/);
    });

    it('never deletes the last workspace', async () => {
      const { owner, org, workspace } = await world();
      const base = `${API}/organizations/${org.id}/workspaces`;
      expect((await owner.b.delete(`${base}/${workspace.id}`)).status).toBe(409);
      const extra = await owner.b.post(base).send({ name: 'Second' });
      expect((await owner.b.delete(`${base}/${workspace.id}`)).status).toBe(204);
      expect((await owner.b.delete(`${base}/${extra.body.workspace.id}`)).status).toBe(409);
    });

    it('cannot reach another organization’s workspace through your own organization’s URL', async () => {
      const { owner, outsider, org, otherOrg } = await world();
      const foreign = await prisma.workspace.findFirstOrThrow({
        where: { organizationId: otherOrg.id },
      });
      const base = `${API}/organizations/${org.id}/workspaces/${foreign.id}`;
      expect((await owner.b.get(base)).status).toBe(404);
      expect((await owner.b.patch(base).send({ name: 'Stolen' })).status).toBe(404);
      expect((await owner.b.delete(base)).status).toBe(404);
      const stored = await prisma.workspace.findUniqueOrThrow({ where: { id: foreign.id } });
      expect(stored.name).toBe('General');
      expect(stored.organizationId).toBe(otherOrg.id);
      expect(outsider.id).toBeDefined();
    });

    it('validates workspace input', async () => {
      const { owner, org, workspace } = await world();
      const base = `${API}/organizations/${org.id}/workspaces`;
      expect((await owner.b.post(base).send({ name: '' })).status).toBe(400);
      expect(
        (await owner.b.patch(`${base}/${workspace.id}`).send({ organizationId: 'x' })).status,
      ).toBe(400);
      expect((await owner.b.get(`${base}/not-a-uuid`)).status).toBe(400);
    });
  });
});
