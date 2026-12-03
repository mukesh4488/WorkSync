import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { TestUser, addMember } from './org-helpers';
import { API, buildWorld, World } from './project-helpers';

describe('Channels and direct messages (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;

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
    await prisma.channel.deleteMany(); // members and messages go with them
    await prisma.$executeRawUnsafe('TRUNCATE TABLE audit_logs');
    // Some tests remove people from the organization: put everyone back as they were.
    const roles = [
      [w.admin, 'ADMIN'],
      [w.pm, 'PROJECT_MANAGER'],
      [w.dev, 'DEVELOPER'],
      [w.member, 'MEMBER'],
      [w.viewer, 'VIEWER'],
    ] as const;
    for (const [user, role] of roles) {
      await prisma.organizationMember.upsert({
        where: { organizationId_userId: { organizationId: w.org.id, userId: user.id } },
        update: {},
        create: { organizationId: w.org.id, userId: user.id, role },
      });
    }
  });

  const base = (orgId = w.org.id) => `${API}/organizations/${orgId}`;
  const create = (user: TestUser, body: Record<string, unknown> = {}, orgId = w.org.id) =>
    user.b
      .post(`${base(orgId)}/channels`)
      .send({ workspaceId: w.workspace.id, type: 'PUBLIC', name: 'general', ...body });
  const mk = async (user: TestUser, body: Record<string, unknown> = {}) => {
    const res = await create(user, body);
    expect(res.status).toBe(201);
    return res.body.channel as { id: string; type: string; role: string; memberCount: number };
  };
  const openDm = (user: TestUser, other: TestUser) =>
    user.b.post(`${base()}/direct-messages`).send({ userId: other.id });
  const mkDm = async (user: TestUser, other: TestUser) => {
    const res = await openDm(user, other);
    expect(res.status).toBe(200);
    return res.body.channel as { id: string };
  };
  const reinvite = (user: TestUser) => addMember(app, w.org.id, user, 'MEMBER');
  const ids = (res: { body: { channels: { id: string }[] } }) => res.body.channels.map((c) => c.id);

  describe('creating channels', () => {
    it('lets contributors create a public channel and makes them its owner', async () => {
      const res = await create(w.dev, { name: '  Engineering  ', description: 'All things code' });
      expect(res.status).toBe(201);
      expect(res.body.channel).toMatchObject({
        type: 'PUBLIC',
        name: 'Engineering',
        description: 'All things code',
        workspaceId: w.workspace.id,
        isMember: true,
        role: 'OWNER',
        memberCount: 1,
        canPost: true,
        canManage: true,
        directUser: null,
      });
    });

    it('refuses Viewers (403) and outsiders (404), and creates nothing', async () => {
      expect((await create(w.viewer)).status).toBe(403);
      expect((await create(w.outsider)).status).toBe(404);
      expect(await prisma.channel.count()).toBe(0);
    });

    it('validates names, types and the workspace', async () => {
      expect((await create(w.dev, { name: '   ' })).status).toBe(400);
      expect((await create(w.dev, { name: 'x'.repeat(61) })).status).toBe(400);
      expect((await create(w.dev, { name: '<script>' })).status).toBe(400);
      expect((await create(w.dev, { type: 'DIRECT' })).status).toBe(400); // DMs have their own route
      expect((await create(w.dev, { type: 'NOPE' })).status).toBe(400);
      expect((await create(w.dev, { workspaceId: 'nope' })).status).toBe(400);
      // A workspace of another organization looks like a missing one.
      expect((await create(w.dev, { workspaceId: w.otherWorkspace.id })).status).toBe(404);
    });

    it('keeps names unique per workspace, ignoring case and spacing', async () => {
      await mk(w.dev, { name: 'Release Notes' });
      expect((await create(w.pm, { name: 'release   notes' })).status).toBe(409);
      expect((await create(w.pm, { name: 'RELEASE NOTES', type: 'PRIVATE' })).status).toBe(409);
      const second = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Second', slug: 'second-ws' },
      });
      try {
        // The same name in another workspace is fine.
        expect((await create(w.pm, { name: 'Release Notes', workspaceId: second.id })).status).toBe(
          201,
        );
      } finally {
        await prisma.workspace.delete({ where: { id: second.id } });
      }
    });

    it('lets two requests with the same name race: exactly one wins', async () => {
      const results = await Promise.all(
        [w.dev, w.pm, w.member, w.admin].map((u) => create(u, { name: 'race' })),
      );
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(3);
      expect(await prisma.channel.count()).toBe(1);
    });

    it('adds the chosen people to a private channel, only if they belong to the organization', async () => {
      const ok = await create(w.dev, {
        type: 'PRIVATE',
        name: 'secret',
        memberIds: [w.pm.id, w.member.id, w.dev.id],
      });
      expect(ok.status).toBe(201);
      expect(ok.body.channel.memberCount).toBe(3);
      const foreign = await create(w.dev, {
        type: 'PRIVATE',
        name: 'secret2',
        memberIds: [w.outsider.id],
      });
      expect(foreign.status).toBe(400);
      expect(await prisma.channel.count({ where: { name: 'secret2' } })).toBe(0);
      expect((await create(w.dev, { name: 'pub', memberIds: [w.pm.id] })).status).toBe(400);
    });

    it('records the creation in the audit log', async () => {
      const channel = await mk(w.dev);
      const entry = await prisma.auditLog.findFirst({ where: { action: 'channel.created' } });
      expect(entry).toMatchObject({
        actorId: w.dev.id,
        organizationId: w.org.id,
        targetId: channel.id,
      });
    });
  });

  describe('listing and public channels', () => {
    it('shows joined channels under "mine" and the others under "browse"', async () => {
      const general = await mk(w.dev, { name: 'general' });
      const random = await mk(w.pm, { name: 'random' });
      const mine = await w.dev.b.get(`${base()}/channels`);
      expect(ids(mine)).toEqual([general.id]);
      const browse = await w.dev.b.get(`${base()}/channels?scope=browse`);
      expect(ids(browse)).toEqual([random.id]);
      expect((await w.dev.b.get(`${base()}/channels?scope=weird`)).status).toBe(400);
    });

    it('lets every member, even a Viewer, read a public channel without joining', async () => {
      const general = await mk(w.dev);
      for (const user of [w.owner, w.admin, w.pm, w.member, w.viewer]) {
        const res = await user.b.get(`${base()}/channels/${general.id}`);
        expect(res.status).toBe(200);
        expect(res.body.channel).toMatchObject({ isMember: false, role: null, canPost: false });
      }
    });

    it('lets contributors join (idempotently) and refuses Viewers', async () => {
      const general = await mk(w.dev);
      const join = () => w.member.b.post(`${base()}/channels/${general.id}/join`);
      const first = await join();
      expect(first.status).toBe(200);
      expect(first.body.channel).toMatchObject({ isMember: true, role: 'MEMBER', canPost: true });
      expect((await join()).status).toBe(200);
      expect(await prisma.channelMember.count({ where: { channelId: general.id } })).toBe(2);
      expect((await w.viewer.b.post(`${base()}/channels/${general.id}/join`)).status).toBe(403);
    });

    it('lists members of a public channel to any organization member', async () => {
      const general = await mk(w.dev);
      await w.member.b.post(`${base()}/channels/${general.id}/join`);
      const res = await w.viewer.b.get(`${base()}/channels/${general.id}/members`);
      expect(res.status).toBe(200);
      expect(res.body.members.map((m: { user: { id: string } }) => m.user.id).sort()).toEqual(
        [w.dev.id, w.member.id].sort(),
      );
      expect(res.body.members[0].user).not.toHaveProperty('passwordHash');
    });

    it('lets the channel owner and organization Owner/Admin rename; others not', async () => {
      const general = await mk(w.dev);
      const rename = (u: TestUser, name: string) =>
        u.b.patch(`${base()}/channels/${general.id}`).send({ name });
      expect((await rename(w.dev, 'devs')).status).toBe(200);
      expect((await rename(w.admin, 'engineering')).status).toBe(200);
      expect((await rename(w.owner, 'eng')).status).toBe(200);
      expect((await rename(w.pm, 'nope')).status).toBe(403);
      expect((await rename(w.viewer, 'nope')).status).toBe(403);
      expect((await prisma.channel.findUniqueOrThrow({ where: { id: general.id } })).name).toBe(
        'eng',
      );
      const clash = await mk(w.dev, { name: 'taken' });
      expect(clash.id).toBeDefined();
      expect((await rename(w.dev, 'TAKEN')).status).toBe(409);
      expect((await w.dev.b.patch(`${base()}/channels/${general.id}`).send({})).status).toBe(400);
    });

    it('lets the owner or an Admin delete a public channel, with an audit entry', async () => {
      const a = await mk(w.dev, { name: 'a' });
      const b = await mk(w.dev, { name: 'b' });
      expect((await w.member.b.delete(`${base()}/channels/${a.id}`)).status).toBe(403);
      expect((await w.dev.b.delete(`${base()}/channels/${a.id}`)).status).toBe(204);
      expect((await w.admin.b.delete(`${base()}/channels/${b.id}`)).status).toBe(204);
      expect(await prisma.channel.count()).toBe(0);
      expect(await prisma.auditLog.count({ where: { action: 'channel.deleted' } })).toBe(2);
      expect((await w.dev.b.get(`${base()}/channels/${a.id}`)).status).toBe(404);
    });
  });

  describe('leaving', () => {
    it('hands ownership to the longest-standing member when the only owner leaves', async () => {
      const ch = await mk(w.dev, { type: 'PRIVATE', name: 'team', memberIds: [w.pm.id] });
      await prisma.channelMember.create({ data: { channelId: ch.id, userId: w.member.id } });
      expect((await w.dev.b.post(`${base()}/channels/${ch.id}/leave`)).status).toBe(204);
      const rows = await prisma.channelMember.findMany({ where: { channelId: ch.id } });
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.userId === w.pm.id)?.role).toBe('OWNER');
      expect(rows.find((r) => r.userId === w.member.id)?.role).toBe('MEMBER');
      // The former owner no longer sees it at all.
      expect((await w.dev.b.get(`${base()}/channels/${ch.id}`)).status).toBe(404);
    });

    it('deletes a private channel when its last member leaves, but keeps a public one', async () => {
      const priv = await mk(w.dev, { type: 'PRIVATE', name: 'solo' });
      const pub = await mk(w.dev, { name: 'open' });
      expect((await w.dev.b.post(`${base()}/channels/${priv.id}/leave`)).status).toBe(204);
      expect((await w.dev.b.post(`${base()}/channels/${pub.id}/leave`)).status).toBe(204);
      expect(await prisma.channel.findUnique({ where: { id: priv.id } })).toBeNull();
      expect(await prisma.channel.findUnique({ where: { id: pub.id } })).not.toBeNull();
      // Still readable by everyone, joinable again.
      expect((await w.member.b.get(`${base()}/channels/${pub.id}`)).status).toBe(200);
    });

    it('two owners leaving at the same moment never leave members without an owner', async () => {
      const ch = await mk(w.dev, {
        type: 'PRIVATE',
        name: 'duo',
        memberIds: [w.pm.id, w.member.id],
      });
      await prisma.channelMember.update({
        where: { channelId_userId: { channelId: ch.id, userId: w.pm.id } },
        data: { role: 'OWNER' },
      });
      await Promise.all([
        w.dev.b.post(`${base()}/channels/${ch.id}/leave`),
        w.pm.b.post(`${base()}/channels/${ch.id}/leave`),
      ]);
      const rows = await prisma.channelMember.findMany({ where: { channelId: ch.id } });
      expect(rows.map((r) => [r.userId, r.role])).toEqual([[w.member.id, 'OWNER']]);
    });

    it('answers 403 when a non-member of a public channel tries to leave it', async () => {
      const pub = await mk(w.dev);
      expect((await w.member.b.post(`${base()}/channels/${pub.id}/leave`)).status).toBe(403);
    });
  });

  describe('private channels: managing people', () => {
    it('lets the owner add and remove members; nobody else', async () => {
      const ch = await mk(w.dev, { type: 'PRIVATE', name: 'core', memberIds: [w.member.id] });
      const add = (u: TestUser, userIds: string[]) =>
        u.b.post(`${base()}/channels/${ch.id}/members`).send({ userIds });
      // A plain member sees the channel but may not change its people.
      expect((await add(w.member, [w.pm.id])).status).toBe(403);
      const ok = await add(w.dev, [w.pm.id, w.pm.id]);
      expect(ok.status).toBe(200);
      expect(ok.body.members).toHaveLength(3);
      expect((await add(w.dev, [w.outsider.id])).status).toBe(400); // not in this organization
      expect((await add(w.dev, [])).status).toBe(400);

      expect(
        (await w.member.b.delete(`${base()}/channels/${ch.id}/members/${w.pm.id}`)).status,
      ).toBe(403);
      expect((await w.dev.b.delete(`${base()}/channels/${ch.id}/members/${w.pm.id}`)).status).toBe(
        204,
      );
      expect((await w.dev.b.delete(`${base()}/channels/${ch.id}/members/${w.pm.id}`)).status).toBe(
        404,
      ); // already gone
      expect((await w.dev.b.delete(`${base()}/channels/${ch.id}/members/${w.dev.id}`)).status).toBe(
        400,
      ); // use leave
      // The removed person lost access at once.
      expect((await w.pm.b.get(`${base()}/channels/${ch.id}`)).status).toBe(404);
    });

    it('does not let anyone add people to a public channel or a DM', async () => {
      const pub = await mk(w.dev);
      const dm = await mkDm(w.dev, w.pm);
      for (const id of [pub.id, dm.id]) {
        const res = await w.dev.b
          .post(`${base()}/channels/${id}/members`)
          .send({ userIds: [w.member.id] });
        expect(res.status).toBe(403);
      }
    });

    it('audits member changes', async () => {
      const ch = await mk(w.dev, { type: 'PRIVATE', name: 'audited' });
      await w.dev.b.post(`${base()}/channels/${ch.id}/members`).send({ userIds: [w.pm.id] });
      await w.dev.b.delete(`${base()}/channels/${ch.id}/members/${w.pm.id}`);
      const actions = (await prisma.auditLog.findMany()).map((a) => a.action).sort();
      expect(actions).toEqual([
        'channel.created',
        'channel.member_removed',
        'channel.members_added',
      ]);
    });
  });

  describe('direct messages', () => {
    it('opens one conversation between two people, whoever starts it', async () => {
      const a = await openDm(w.dev, w.pm);
      expect(a.status).toBe(200);
      expect(a.body.channel).toMatchObject({
        type: 'DIRECT',
        name: null,
        workspaceId: null,
        memberCount: 2,
        isMember: true,
        canPost: true,
        canManage: false,
        directUser: { id: w.pm.id, name: w.pm.name },
      });
      const again = await openDm(w.dev, w.pm);
      const reverse = await openDm(w.pm, w.dev);
      expect(again.body.channel.id).toBe(a.body.channel.id);
      expect(reverse.body.channel.id).toBe(a.body.channel.id);
      expect(reverse.body.channel.directUser).toMatchObject({ id: w.dev.id });
      expect(await prisma.channel.count({ where: { type: 'DIRECT' } })).toBe(1);
    });

    it('creates exactly one conversation even when both people start it at the same moment', async () => {
      const results = await Promise.all([
        openDm(w.dev, w.pm),
        openDm(w.pm, w.dev),
        openDm(w.dev, w.pm),
        openDm(w.pm, w.dev),
        openDm(w.dev, w.pm),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      expect(new Set(results.map((r) => r.body.channel.id)).size).toBe(1);
      expect(await prisma.channel.count({ where: { type: 'DIRECT' } })).toBe(1);
    });

    it('refuses yourself, outsiders, unknown people and Viewers starting one', async () => {
      expect((await openDm(w.dev, w.dev)).status).toBe(400);
      expect((await openDm(w.dev, w.outsider)).status).toBe(404); // not in this organization
      expect((await openDm(w.viewer, w.dev)).status).toBe(403);
      expect((await openDm(w.outsider, w.dev)).status).toBe(404);
      const bad = await w.dev.b.post(`${base()}/direct-messages`).send({ userId: 'nope' });
      expect(bad.status).toBe(400);
      expect(await prisma.channel.count()).toBe(0);
    });

    it('lets a Viewer receive a DM but not start or answer one', async () => {
      const dm = await mkDm(w.dev, w.viewer);
      const seen = await w.viewer.b.get(`${base()}/channels/${dm.id}`);
      expect(seen.status).toBe(200);
      expect(seen.body.channel).toMatchObject({ isMember: true, canPost: false });
    });

    it('can never be renamed, deleted, left, or given more people', async () => {
      const dm = await mkDm(w.dev, w.pm);
      const url = `${base()}/channels/${dm.id}`;
      expect((await w.dev.b.patch(url).send({ name: 'x' })).status).toBe(403);
      expect((await w.dev.b.delete(url)).status).toBe(403);
      expect((await w.dev.b.post(`${url}/leave`)).status).toBe(403);
      expect((await w.dev.b.post(`${url}/join`)).status).toBe(200); // already in: no change
      expect(await prisma.channelMember.count({ where: { channelId: dm.id } })).toBe(2);
    });

    it('lists DMs only for the two people', async () => {
      const dm = await mkDm(w.dev, w.pm);
      expect(ids(await w.dev.b.get(`${base()}/channels`))).toEqual([dm.id]);
      expect(ids(await w.pm.b.get(`${base()}/channels`))).toEqual([dm.id]);
      for (const user of [w.owner, w.admin, w.member, w.viewer]) {
        expect(ids(await user.b.get(`${base()}/channels`))).toEqual([]);
        expect(ids(await user.b.get(`${base()}/channels?scope=browse`))).toEqual([]);
      }
    });
  });

  // THE privacy tests: a private channel and a DM must be invisible to everyone who is not in them,
  // whatever their role, through every route, and must look exactly like a missing id.
  describe('privacy probes', () => {
    const probes = (
      id: string,
      otherUserId: string,
    ): [string, string, Record<string, unknown>?][] => [
      ['get', `/channels/${id}`],
      ['get', `/channels/${id}/members`],
      ['patch', `/channels/${id}`, { name: 'hacked' }],
      ['delete', `/channels/${id}`],
      ['post', `/channels/${id}/join`],
      ['post', `/channels/${id}/leave`],
      ['post', `/channels/${id}/members`, { userIds: [otherUserId] }],
      ['delete', `/channels/${id}/members/${otherUserId}`],
      ['post', `/channels/${id}/read`],
    ];
    const fire = (
      u: TestUser,
      [method, path, body]: [string, string, Record<string, unknown>?],
      orgId = w.org.id,
    ) => {
      const req = (
        u.b as unknown as Record<
          string,
          (url: string) => { send: (b?: unknown) => Promise<{ status: number; body: unknown }> }
        >
      )[method]!(`${base(orgId)}${path}`);
      return body ? req.send(body) : req.send();
    };

    it.each([
      ['a private channel', 'PRIVATE'],
      ['a direct message', 'DIRECT'],
    ])('hides %s from everyone who is not in it', async (_label, type) => {
      const channel =
        type === 'PRIVATE'
          ? await mk(w.dev, { type: 'PRIVATE', name: 'confidential', memberIds: [w.pm.id] })
          : await mkDm(w.dev, w.pm);
      const missing = '00000000-0000-4000-8000-000000000000';
      // Outsiders of the channel: the organization's Owner and Admin included.
      for (const user of [w.owner, w.admin, w.member, w.viewer]) {
        for (const probe of probes(channel.id, w.member.id)) {
          const real = await fire(user, probe);
          const fake = await fire(user, [
            probe[0],
            probe[1].replace(channel.id, missing),
            probe[2],
          ]);
          // Never success. Viewers get the role refusal (403) on write routes for ANY id, which
          // reveals nothing; everyone else gets 404.
          const needsWriteRole =
            probe[0] === 'patch' ||
            probe[0] === 'delete' ||
            probe[1].endsWith('/join') ||
            (probe[0] === 'post' && probe[1].endsWith('/members'));
          const expected = user === w.viewer && needsWriteRole ? 403 : 404;
          expect({ who: user.name, route: probe, status: real.status }).toEqual({
            who: user.name,
            route: probe,
            status: expected,
          });
          expect(fake.status).toBe(expected);
          // Identical to a channel that never existed, not just the same status.
          expect({ ...(real.body as object), requestId: 0 }).toEqual({
            ...(fake.body as object),
            requestId: 0,
          });
        }
      }
      // Nothing changed.
      const row = await prisma.channel.findUniqueOrThrow({
        where: { id: channel.id },
        include: { members: true },
      });
      expect(row.name === 'hacked').toBe(false);
      expect(row.members.map((m) => m.userId).sort()).toEqual(
        type === 'PRIVATE' ? [w.dev.id, w.pm.id].sort() : [w.dev.id, w.pm.id].sort(),
      );
      // And it never appears in any list or browse.
      for (const user of [w.owner, w.admin, w.member, w.viewer]) {
        for (const scope of ['mine', 'browse']) {
          expect(ids(await user.b.get(`${base()}/channels?scope=${scope}`))).not.toContain(
            channel.id,
          );
        }
      }
    });

    it.each(['PRIVATE', 'DIRECT'])(
      'gives another organization nothing: not through its own URL, not through the real one (%s)',
      async (type) => {
        const channel =
          type === 'PRIVATE'
            ? await mk(w.dev, { type: 'PRIVATE', name: 'confidential' })
            : await mkDm(w.dev, w.pm);
        for (const probe of probes(channel.id, w.member.id)) {
          // The real organization's URL: not a member there at all.
          expect((await fire(w.outsider, probe)).status).toBe(404);
          // Their OWN organization's URL with the foreign channel id.
          expect((await fire(w.outsider, probe, w.otherOrg.id)).status).toBe(404);
        }
        // Public channels do not leak across organizations either.
        const pub = await mk(w.dev, { name: 'open-channel' });
        expect((await w.outsider.b.get(`${base(w.otherOrg.id)}/channels/${pub.id}`)).status).toBe(
          404,
        );
        expect(ids(await w.outsider.b.get(`${base(w.otherOrg.id)}/channels?scope=browse`))).toEqual(
          [],
        );
      },
    );

    it('never lets an Admin or Owner add themselves to a private channel', async () => {
      const ch = await mk(w.dev, { type: 'PRIVATE', name: 'confidential' });
      expect((await w.admin.b.post(`${base()}/channels/${ch.id}/join`)).status).toBe(404);
      expect(
        (
          await w.owner.b
            .post(`${base()}/channels/${ch.id}/members`)
            .send({ userIds: [w.owner.id] })
        ).status,
      ).toBe(404);
    });
  });

  describe('immediate revocation when someone leaves or is removed from the organization', () => {
    it('removes them from every channel and DM, and hands over ownership', async () => {
      const priv = await mk(w.dev, { type: 'PRIVATE', name: 'team', memberIds: [w.pm.id] });
      const pub = await mk(w.dev, { name: 'open' });
      const dm = await mkDm(w.dev, w.pm);

      const res = await w.owner.b.delete(`${base()}/members/${w.dev.id}`);
      expect(res.status).toBe(204);

      expect(await prisma.channelMember.count({ where: { userId: w.dev.id } })).toBe(0);
      // The remaining member of the private channel became owner; the public channel is kept.
      const members = await prisma.channelMember.findMany({ where: { channelId: priv.id } });
      expect(members.map((m) => [m.userId, m.role])).toEqual([[w.pm.id, 'OWNER']]);
      expect(await prisma.channel.findUnique({ where: { id: pub.id } })).not.toBeNull();
      // The other person keeps the conversation they were part of.
      expect((await w.pm.b.get(`${base()}/channels/${dm.id}`)).status).toBe(200);
      // The removed person gets nothing, anywhere, because they are no longer in the organization.
      for (const id of [priv.id, pub.id, dm.id]) {
        expect((await w.dev.b.get(`${base()}/channels/${id}`)).status).toBe(404);
      }
    });

    it('does not bring back private access when the person is invited again', async () => {
      const priv = await mk(w.dev, { type: 'PRIVATE', name: 'team', memberIds: [w.member.id] });
      await w.owner.b.delete(`${base()}/members/${w.member.id}`);
      await reinvite(w.member); // "re-invited"
      expect((await w.member.b.get(`${base()}/channels/${priv.id}`)).status).toBe(404);
      expect(ids(await w.member.b.get(`${base()}/channels`))).toEqual([]);
    });

    it('lets a DM resume only when someone opens it again', async () => {
      const dm = await mkDm(w.dev, w.member);
      await w.owner.b.delete(`${base()}/members/${w.member.id}`);
      await reinvite(w.member);
      expect((await w.member.b.get(`${base()}/channels/${dm.id}`)).status).toBe(404);
      const again = await mkDm(w.dev, w.member);
      expect(again.id).toBe(dm.id);
      expect((await w.member.b.get(`${base()}/channels/${dm.id}`)).status).toBe(200);
    });

    it('applies when a member leaves on their own too', async () => {
      const priv = await mk(w.dev, { type: 'PRIVATE', name: 'team', memberIds: [w.member.id] });
      expect((await w.member.b.post(`${base()}/leave`)).status).toBe(204);
      expect(
        await prisma.channelMember.count({ where: { channelId: priv.id, userId: w.member.id } }),
      ).toBe(0);
      await reinvite(w.member);
    });

    it('removes channels together with their workspace', async () => {
      const second = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Temp', slug: 'temp-ws' },
      });
      const ch = await mk(w.dev, { workspaceId: second.id, name: 'temp-channel' });
      const del = await w.owner.b.delete(`${base()}/workspaces/${second.id}`);
      expect(del.status).toBe(204);
      expect((await w.dev.b.get(`${base()}/channels/${ch.id}`)).status).toBe(404);
    });
  });

  describe('database rules (the last line of defence)', () => {
    it('refuses channels whose shape contradicts their type', async () => {
      const base_ = { organizationId: w.org.id, createdById: w.dev.id };
      await expect(
        prisma.channel.create({
          data: { ...base_, type: 'DIRECT', name: 'named-dm', nameKey: 'named-dm', dmKey: 'a:b' },
        }),
      ).rejects.toThrow();
      await expect(
        prisma.channel.create({
          data: { ...base_, type: 'DIRECT', dmKey: 'a:b', workspaceId: w.workspace.id },
        }),
      ).rejects.toThrow();
      await expect(
        prisma.channel.create({ data: { ...base_, type: 'PUBLIC', name: 'x', nameKey: 'x' } }), // no workspace
      ).rejects.toThrow();
      await expect(
        prisma.channel.create({
          data: {
            ...base_,
            type: 'PRIVATE',
            name: 'x',
            nameKey: 'x',
            workspaceId: w.workspace.id,
            dmKey: 'a:b',
          },
        }),
      ).rejects.toThrow();
    });
  });
});
