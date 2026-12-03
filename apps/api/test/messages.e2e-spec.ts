import type { INestApplication } from '@nestjs/common';
import type { MessageDto } from '@worksync/shared';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { TestUser } from './org-helpers';
import { API, buildWorld, World } from './project-helpers';

describe('Messages and threads (e2e)', () => {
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
    await prisma.channel.deleteMany();
  });

  const base = `${API}/organizations`;
  const org = () => `${base}/${w.org.id}`;
  const mkChannel = async (
    user: TestUser,
    body: Record<string, unknown> = {},
  ): Promise<{ id: string }> => {
    const res = await user.b
      .post(`${org()}/channels`)
      .send({ workspaceId: w.workspace.id, type: 'PUBLIC', name: 'general', ...body });
    expect(res.status).toBe(201);
    return res.body.channel;
  };
  const join = async (user: TestUser, channelId: string) => {
    expect((await user.b.post(`${org()}/channels/${channelId}/join`)).status).toBe(200);
  };
  const mkDm = async (user: TestUser, other: TestUser) =>
    (await user.b.post(`${org()}/direct-messages`).send({ userId: other.id })).body.channel as {
      id: string;
    };
  const url = (channelId: string, orgId = w.org.id) =>
    `${base}/${orgId}/channels/${channelId}/messages`;
  const post = (user: TestUser, channelId: string, body: Record<string, unknown> = {}) =>
    user.b.post(url(channelId)).send({ body: 'Hello team', ...body });
  const say = async (user: TestUser, channelId: string, body = 'hi', extra = {}) => {
    const res = await post(user, channelId, { body, ...extra });
    expect(res.status).toBe(201);
    return res.body.message as MessageDto;
  };
  const history = async (user: TestUser, channelId: string, query = '') => {
    const res = await user.b.get(`${url(channelId)}${query}`);
    expect(res.status).toBe(200);
    return res.body as { messages: MessageDto[]; nextCursor: string | null };
  };
  const unread = async (user: TestUser, channelId: string) => {
    const res = await user.b.get(`${org()}/channels/${channelId}`);
    return res.body.channel.unreadCount as number;
  };

  describe('posting', () => {
    it('lets a member post; the text is trimmed and attributed', async () => {
      const ch = await mkChannel(w.dev);
      const res = await post(w.dev, ch.id, { body: '  Deploy is green  ' });
      expect(res.status).toBe(201);
      expect(res.body.message).toMatchObject({
        channelId: ch.id,
        parentId: null,
        body: 'Deploy is green',
        deleted: false,
        editedAt: null,
        replyCount: 0,
        author: { id: w.dev.id, name: w.dev.name },
      });
      expect(res.body.message.author).not.toHaveProperty('passwordHash');
    });

    it('needs membership: reading a public channel is not enough', async () => {
      const ch = await mkChannel(w.dev);
      const res = await post(w.member, ch.id);
      expect(res.status).toBe(403);
      expect(await prisma.message.count()).toBe(0);
      await join(w.member, ch.id);
      expect((await post(w.member, ch.id)).status).toBe(201);
    });

    it('refuses Viewers everywhere, even in a DM addressed to them', async () => {
      const pub = await mkChannel(w.dev);
      expect((await post(w.viewer, pub.id)).status).toBe(403);
      const dm = await mkDm(w.dev, w.viewer);
      expect((await post(w.viewer, dm.id)).status).toBe(403);
      expect((await post(w.dev, dm.id)).status).toBe(201);
      // The Viewer can read it.
      expect((await history(w.viewer, dm.id)).messages).toHaveLength(1);
    });

    it('validates the text', async () => {
      const ch = await mkChannel(w.dev);
      expect((await post(w.dev, ch.id, { body: '' })).status).toBe(400);
      expect((await post(w.dev, ch.id, { body: '   \n  ' })).status).toBe(400);
      expect((await post(w.dev, ch.id, { body: 'x'.repeat(4001) })).status).toBe(400);
      expect((await post(w.dev, ch.id, { body: 'x'.repeat(4000) })).status).toBe(201);
      expect((await post(w.dev, ch.id, { body: 42 })).status).toBe(400);
      expect((await post(w.dev, ch.id, { parentId: 'nope' })).status).toBe(400);
      expect((await post(w.dev, ch.id, { mentions: Array(21).fill(w.pm.id) })).status).toBe(400);
    });

    it('stores markup as plain text, never as HTML', async () => {
      const ch = await mkChannel(w.dev);
      const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';
      const msg = await say(w.dev, ch.id, evil);
      expect(msg.body).toBe(evil);
      expect((await history(w.dev, ch.id)).messages[0]!.body).toBe(evil);
    });

    it('keeps only mentions of people who are IN the channel', async () => {
      const ch = await mkChannel(w.dev, { type: 'PRIVATE', name: 'core', memberIds: [w.pm.id] });
      // The people who must NOT be stored are members of OTHER channels (also in another
      // organization), so only a check against THIS channel's members can exclude them.
      await mkChannel(w.member, { name: 'elsewhere' });
      const foreign = await w.outsider.b
        .post(`${base}/${w.otherOrg.id}/channels`)
        .send({ workspaceId: w.otherWorkspace.id, type: 'PUBLIC', name: 'elsewhere' });
      expect(foreign.status).toBe(201);
      const msg = await say(w.dev, ch.id, 'hey', {
        // pm is in; member is in the organization but NOT in the channel; outsider is in another
        // organization; dev is the author.
        mentions: [w.pm.id, w.member.id, w.outsider.id, w.dev.id],
      });
      expect(msg.mentions).toEqual([w.pm.id]);
      expect(await prisma.messageMention.count()).toBe(1);
    });

    it('refuses outsiders with 404 and stores nothing', async () => {
      const ch = await mkChannel(w.dev);
      expect((await post(w.outsider, ch.id)).status).toBe(404);
      expect((await w.outsider.b.post(url(ch.id, w.otherOrg.id)).send({ body: 'x' })).status).toBe(
        404,
      );
      expect(await prisma.message.count()).toBe(0);
    });
  });

  describe('history and pagination', () => {
    it('reads a public channel without joining, including as a Viewer', async () => {
      const ch = await mkChannel(w.dev);
      await say(w.dev, ch.id, 'first');
      for (const user of [w.owner, w.admin, w.member, w.viewer]) {
        expect((await history(user, ch.id)).messages.map((m) => m.body)).toEqual(['first']);
      }
    });

    it('pages through 120 messages with no gaps, no repeats, in order', async () => {
      const ch = await mkChannel(w.dev);
      const user = await prisma.user.findUniqueOrThrow({ where: { id: w.dev.id } });
      const start = Date.now() - 1_000_000;
      await prisma.message.createMany({
        data: Array.from({ length: 120 }, (_, i) => ({
          organizationId: w.org.id,
          channelId: ch.id,
          authorId: user.id,
          body: `m${i}`,
          createdAt: new Date(start + i * 1000),
        })),
      });
      const seen: string[] = [];
      let cursor: string | null = null;
      const sizes: number[] = [];
      do {
        const page: { messages: MessageDto[]; nextCursor: string | null } = await history(
          w.member,
          ch.id,
          cursor ? `?before=${cursor}` : '',
        );
        sizes.push(page.messages.length);
        seen.unshift(...page.messages.map((m) => m.body)); // older pages go in front
        cursor = page.nextCursor;
      } while (cursor);
      expect(sizes).toEqual([50, 50, 20]);
      expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => `m${i}`));
    });

    it('keeps a stable order for messages with the same timestamp', async () => {
      const ch = await mkChannel(w.dev);
      const when = new Date();
      await prisma.message.createMany({
        data: Array.from({ length: 7 }, (_, i) => ({
          organizationId: w.org.id,
          channelId: ch.id,
          authorId: w.dev.id,
          body: `same${i}`,
          createdAt: when,
        })),
      });
      const collected: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { messages: MessageDto[]; nextCursor: string | null } = await history(
          w.dev,
          ch.id,
          `?limit=3${cursor ? `&before=${cursor}` : ''}`,
        );
        collected.push(...page.messages.map((m) => m.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(collected).toHaveLength(7);
      expect(new Set(collected).size).toBe(7);
    });

    it('validates the page size and the cursor', async () => {
      const a = await mkChannel(w.dev, { name: 'a' });
      const b = await mkChannel(w.dev, { name: 'b' });
      const other = await say(w.dev, b.id, 'in b');
      expect((await w.dev.b.get(`${url(a.id)}?limit=101`)).status).toBe(400);
      expect((await w.dev.b.get(`${url(a.id)}?limit=0`)).status).toBe(400);
      expect((await w.dev.b.get(`${url(a.id)}?before=nope`)).status).toBe(400);
      // A cursor that is a message of another channel is just "invalid", not a lookup of it.
      expect((await w.dev.b.get(`${url(a.id)}?before=${other.id}`)).status).toBe(400);
    });

    it('shows deleted messages as empty tombstones', async () => {
      const ch = await mkChannel(w.dev);
      const msg = await say(w.dev, ch.id, 'oops secret');
      expect((await w.dev.b.delete(`${url(ch.id)}/${msg.id}`)).status).toBe(204);
      const page = await history(w.member, ch.id);
      expect(page.messages[0]).toMatchObject({ id: msg.id, body: '', deleted: true, mentions: [] });
    });
  });

  describe('threads', () => {
    it('adds replies under a top-level message and counts them', async () => {
      const ch = await mkChannel(w.dev);
      await join(w.pm, ch.id);
      const parent = await say(w.dev, ch.id, 'question?');
      const r1 = await say(w.pm, ch.id, 'answer 1', { parentId: parent.id });
      await say(w.dev, ch.id, 'answer 2', { parentId: parent.id });
      expect(r1.parentId).toBe(parent.id);

      const main = await history(w.dev, ch.id);
      expect(main.messages).toHaveLength(1); // replies are not in the channel's main list
      expect(main.messages[0]).toMatchObject({ id: parent.id, replyCount: 2 });
      expect(main.messages[0]!.lastReplyAt).not.toBeNull();

      const thread = await history(w.dev, ch.id, `?parentId=${parent.id}`);
      expect(thread.messages.map((m) => m.body)).toEqual(['answer 1', 'answer 2']);
    });

    it('allows one level only, and only inside the same channel', async () => {
      const a = await mkChannel(w.dev, { name: 'a' });
      const b = await mkChannel(w.dev, { name: 'b' });
      const parentA = await say(w.dev, a.id, 'in a');
      const reply = await say(w.dev, a.id, 'reply', { parentId: parentA.id });
      expect((await post(w.dev, a.id, { parentId: reply.id })).status).toBe(404); // reply to a reply
      expect((await post(w.dev, b.id, { parentId: parentA.id })).status).toBe(404); // other channel
      expect(
        (await post(w.dev, a.id, { parentId: '00000000-0000-4000-8000-000000000000' })).status,
      ).toBe(404);
      expect(await prisma.message.count()).toBe(2);
    });

    it('keeps replies when the parent is deleted, but takes no new ones', async () => {
      const ch = await mkChannel(w.dev);
      const parent = await say(w.dev, ch.id, 'start');
      await say(w.dev, ch.id, 'reply', { parentId: parent.id });
      await w.dev.b.delete(`${url(ch.id)}/${parent.id}`);
      expect((await history(w.dev, ch.id, `?parentId=${parent.id}`)).messages).toHaveLength(1);
      expect((await post(w.dev, ch.id, { parentId: parent.id })).status).toBe(404);
    });

    it('lists a thread only through its own channel', async () => {
      const a = await mkChannel(w.dev, { name: 'a' });
      const b = await mkChannel(w.dev, { name: 'b' });
      const parent = await say(w.dev, a.id, 'in a');
      expect((await w.dev.b.get(`${url(b.id)}?parentId=${parent.id}`)).status).toBe(404);
    });
  });

  describe('editing', () => {
    it('lets only the author edit, and marks it edited', async () => {
      const ch = await mkChannel(w.dev, { type: 'PRIVATE', name: 'p', memberIds: [w.pm.id] });
      const msg = await say(w.pm, ch.id, 'original');
      const edit = (u: TestUser, body: string) =>
        u.b.patch(`${url(ch.id)}/${msg.id}`).send({ body });
      expect((await edit(w.dev, 'rewritten by owner')).status).toBe(403); // not even the channel owner
      const ok = await edit(w.pm, '  fixed  ');
      expect(ok.status).toBe(200);
      expect(ok.body.message).toMatchObject({ body: 'fixed', deleted: false });
      expect(ok.body.message.editedAt).not.toBeNull();
      expect((await edit(w.pm, '')).status).toBe(400);
    });

    it("refuses editing someone else's message in a public channel, even for an Admin", async () => {
      const ch = await mkChannel(w.dev);
      const msg = await say(w.dev, ch.id, 'mine');
      const res = await w.admin.b.patch(`${url(ch.id)}/${msg.id}`).send({ body: 'changed' });
      expect(res.status).toBe(403);
      expect((await prisma.message.findUniqueOrThrow({ where: { id: msg.id } })).body).toBe('mine');
    });

    it('refuses edits after leaving the channel, and of deleted or foreign messages', async () => {
      const a = await mkChannel(w.dev, { name: 'a' });
      const b = await mkChannel(w.dev, { name: 'b' });
      await join(w.pm, a.id);
      const msg = await say(w.pm, a.id, 'mine');
      const other = await say(w.dev, b.id, 'in b');
      // Wrong channel in the URL: the message is "not found" there.
      expect((await w.dev.b.patch(`${url(a.id)}/${other.id}`).send({ body: 'x' })).status).toBe(
        404,
      );
      await w.pm.b.post(`${org()}/channels/${a.id}/leave`);
      expect((await w.pm.b.patch(`${url(a.id)}/${msg.id}`).send({ body: 'x' })).status).toBe(403);
      await join(w.pm, a.id);
      await w.pm.b.delete(`${url(a.id)}/${msg.id}`);
      expect((await w.pm.b.patch(`${url(a.id)}/${msg.id}`).send({ body: 'x' })).status).toBe(404);
    });

    it('replaces the mentions of an edited message', async () => {
      const ch = await mkChannel(w.dev, {
        type: 'PRIVATE',
        name: 'p',
        memberIds: [w.pm.id, w.member.id],
      });
      const msg = await say(w.dev, ch.id, 'hi @priya', { mentions: [w.pm.id] });
      const res = await w.dev.b
        .patch(`${url(ch.id)}/${msg.id}`)
        .send({ body: 'hi @mia', mentions: [w.member.id] });
      expect(res.body.message.mentions).toEqual([w.member.id]);
    });
  });

  describe('deleting', () => {
    it('erases the text for good (the row stays as a tombstone)', async () => {
      const ch = await mkChannel(w.dev);
      const msg = await say(w.dev, ch.id, 'secret password hunter2', { mentions: [] });
      expect((await w.dev.b.delete(`${url(ch.id)}/${msg.id}`)).status).toBe(204);
      const row = await prisma.message.findUniqueOrThrow({ where: { id: msg.id } });
      expect(row.body).toBe('');
      expect(row.deletedAt).not.toBeNull();
      // Deleting again is harmless.
      expect((await w.dev.b.delete(`${url(ch.id)}/${msg.id}`)).status).toBe(204);
    });

    it('lets the author, the owner of the channel, or (public only) an Admin delete', async () => {
      const priv = await mkChannel(w.dev, {
        type: 'PRIVATE',
        name: 'p',
        memberIds: [w.pm.id, w.member.id],
      });
      const m1 = await say(w.member, priv.id, 'x');
      const m2 = await say(w.member, priv.id, 'y');
      expect((await w.pm.b.delete(`${url(priv.id)}/${m1.id}`)).status).toBe(403); // plain member
      expect((await w.dev.b.delete(`${url(priv.id)}/${m1.id}`)).status).toBe(204); // channel owner
      expect((await w.member.b.delete(`${url(priv.id)}/${m2.id}`)).status).toBe(204); // author

      const pub = await mkChannel(w.dev, { name: 'pub' });
      await join(w.member, pub.id);
      const m3 = await say(w.member, pub.id, 'z');
      const m4 = await say(w.member, pub.id, 'w');
      expect((await w.pm.b.delete(`${url(pub.id)}/${m3.id}`)).status).toBe(403);
      expect((await w.admin.b.delete(`${url(pub.id)}/${m3.id}`)).status).toBe(204);
      expect((await w.dev.b.delete(`${url(pub.id)}/${m4.id}`)).status).toBe(204); // channel owner
    });

    it('gives an Admin outside a private channel no say at all', async () => {
      const priv = await mkChannel(w.dev, { type: 'PRIVATE', name: 'p' });
      const msg = await say(w.dev, priv.id, 'private words');
      expect((await w.admin.b.delete(`${url(priv.id)}/${msg.id}`)).status).toBe(404);
      expect((await w.owner.b.delete(`${url(priv.id)}/${msg.id}`)).status).toBe(404);
      expect((await prisma.message.findUniqueOrThrow({ where: { id: msg.id } })).body).toBe(
        'private words',
      );
    });

    it('deletes all messages with the channel', async () => {
      const ch = await mkChannel(w.dev);
      const parent = await say(w.dev, ch.id, 'a');
      await say(w.dev, ch.id, 'b', { parentId: parent.id });
      await w.dev.b.delete(`${org()}/channels/${ch.id}`);
      expect(await prisma.message.count()).toBe(0);
    });
  });

  // The privacy tests for message routes. A message can never be reached through a channel the
  // caller cannot see, and a message id never works through the wrong channel.
  describe('privacy probes', () => {
    it.each(['PRIVATE', 'DIRECT'])(
      'hides the messages of a %s conversation from everyone not in it',
      async (type) => {
        const ch =
          type === 'PRIVATE'
            ? await mkChannel(w.dev, {
                type: 'PRIVATE',
                name: 'confidential',
                memberIds: [w.pm.id],
              })
            : await mkDm(w.dev, w.pm);
        const secret = await say(w.dev, ch.id, 'launch codes 1234');
        const missing = '00000000-0000-4000-8000-000000000000';
        for (const user of [w.owner, w.admin, w.member, w.viewer]) {
          const writeStatus = user === w.viewer ? 403 : 404;
          const calls = [
            [user.b.get(url(ch.id)), user.b.get(url(missing)), 404],
            [
              user.b.get(`${url(ch.id)}?parentId=${secret.id}`),
              user.b.get(`${url(missing)}?parentId=${secret.id}`),
              404,
            ],
            [
              user.b.post(url(ch.id)).send({ body: 'intrusion' }),
              user.b.post(url(missing)).send({ body: 'intrusion' }),
              writeStatus,
            ],
            [
              user.b.patch(`${url(ch.id)}/${secret.id}`).send({ body: 'x' }),
              user.b.patch(`${url(missing)}/${secret.id}`).send({ body: 'x' }),
              writeStatus,
            ],
            [
              user.b.delete(`${url(ch.id)}/${secret.id}`),
              user.b.delete(`${url(missing)}/${secret.id}`),
              writeStatus,
            ],
          ] as const;
          for (const [realReq, fakeReq, expected] of calls) {
            const [real, fake] = await Promise.all([realReq, fakeReq]);
            expect({ who: user.name, status: real.status }).toEqual({
              who: user.name,
              status: expected,
            });
            expect(fake.status).toBe(expected);
            expect({ ...(real.body as object), requestId: 0 }).toEqual({
              ...(fake.body as object),
              requestId: 0,
            });
            expect(JSON.stringify(real.body)).not.toContain('launch codes');
          }
        }
        const row = await prisma.message.findUniqueOrThrow({ where: { id: secret.id } });
        expect(row).toMatchObject({ body: 'launch codes 1234', deletedAt: null });
        expect(await prisma.message.count()).toBe(1);
      },
    );

    it('gives other organizations nothing, through either URL', async () => {
      const priv = await mkChannel(w.dev, { type: 'PRIVATE', name: 'confidential' });
      const pub = await mkChannel(w.dev, { name: 'open' });
      const secret = await say(w.dev, priv.id, 'secret');
      const open = await say(w.dev, pub.id, 'open words');
      for (const ch of [priv, pub]) {
        const msg = ch === priv ? secret : open;
        for (const orgId of [w.org.id, w.otherOrg.id]) {
          const u = (id: string) => `${base}/${orgId}/channels/${id}/messages`;
          expect((await w.outsider.b.get(u(ch.id))).status).toBe(404);
          expect((await w.outsider.b.post(u(ch.id)).send({ body: 'x' })).status).toBe(404);
          expect(
            (await w.outsider.b.patch(`${u(ch.id)}/${msg.id}`).send({ body: 'x' })).status,
          ).toBe(404);
          expect((await w.outsider.b.delete(`${u(ch.id)}/${msg.id}`)).status).toBe(404);
        }
      }
      expect(await prisma.message.count({ where: { deletedAt: null } })).toBe(2);
    });

    it('never serves a message through a channel it does not belong to', async () => {
      const priv = await mkChannel(w.dev, { type: 'PRIVATE', name: 'confidential' });
      const pub = await mkChannel(w.dev, { name: 'open' });
      const secret = await say(w.dev, priv.id, 'secret');
      // pm sees the public channel only. Using the secret's id through the public channel fails.
      await join(w.pm, pub.id);
      expect((await w.pm.b.patch(`${url(pub.id)}/${secret.id}`).send({ body: 'x' })).status).toBe(
        404,
      );
      expect((await w.pm.b.delete(`${url(pub.id)}/${secret.id}`)).status).toBe(404);
      expect((await w.pm.b.get(`${url(pub.id)}?before=${secret.id}`)).status).toBe(400);
      expect((await w.pm.b.get(`${url(pub.id)}?parentId=${secret.id}`)).status).toBe(404);
      expect((await post(w.pm, pub.id, { parentId: secret.id })).status).toBe(404);
      expect((await prisma.message.findUniqueOrThrow({ where: { id: secret.id } })).body).toBe(
        'secret',
      );
    });

    it('stops everything the moment access is removed', async () => {
      const ch = await mkChannel(w.dev, { type: 'PRIVATE', name: 'team', memberIds: [w.pm.id] });
      await say(w.dev, ch.id, 'before');
      expect((await history(w.pm, ch.id)).messages).toHaveLength(1);
      expect((await w.dev.b.delete(`${org()}/channels/${ch.id}/members/${w.pm.id}`)).status).toBe(
        204,
      );
      expect((await w.pm.b.get(url(ch.id))).status).toBe(404);
      expect((await post(w.pm, ch.id)).status).toBe(404);
      expect(await prisma.message.count()).toBe(1);
    });
  });

  describe('unread counts and reading', () => {
    it("counts other people's messages since the last read, not your own", async () => {
      const ch = await mkChannel(w.dev);
      await join(w.pm, ch.id);
      expect(await unread(w.pm, ch.id)).toBe(0);
      await say(w.dev, ch.id, '1');
      const parent = await say(w.dev, ch.id, '2');
      await say(w.dev, ch.id, 'reply', { parentId: parent.id }); // replies count too
      await say(w.pm, ch.id, 'mine'); // own messages never count
      expect(await unread(w.pm, ch.id)).toBe(3);
      expect(await unread(w.dev, ch.id)).toBe(1);
      expect((await w.pm.b.post(`${org()}/channels/${ch.id}/read`)).status).toBe(204);
      expect(await unread(w.pm, ch.id)).toBe(0);
      await say(w.dev, ch.id, '3');
      expect(await unread(w.pm, ch.id)).toBe(1);
    });

    it('does not count deleted messages, and shows the list numbers per channel', async () => {
      const a = await mkChannel(w.dev, { name: 'a' });
      const b = await mkChannel(w.dev, { name: 'b' });
      await join(w.pm, a.id);
      await join(w.pm, b.id);
      const gone = await say(w.dev, a.id, 'x');
      await say(w.dev, a.id, 'y');
      await say(w.dev, b.id, 'z');
      await w.dev.b.delete(`${url(a.id)}/${gone.id}`);
      const list = await w.pm.b.get(`${org()}/channels`);
      const counts = Object.fromEntries(
        list.body.channels.map((c: { name: string; unreadCount: number }) => [
          c.name,
          c.unreadCount,
        ]),
      );
      expect(counts).toEqual({ a: 1, b: 1 });
    });

    it('starts a newcomer at zero: old history is not "unread"', async () => {
      const ch = await mkChannel(w.dev);
      await say(w.dev, ch.id, 'old 1');
      await say(w.dev, ch.id, 'old 2');
      await join(w.pm, ch.id);
      expect(await unread(w.pm, ch.id)).toBe(0);
      const priv = await mkChannel(w.dev, { type: 'PRIVATE', name: 'p' });
      await say(w.dev, priv.id, 'old');
      await w.dev.b.post(`${org()}/channels/${priv.id}/members`).send({ userIds: [w.member.id] });
      expect(await unread(w.member, priv.id)).toBe(0);
    });

    it('shows no unread number for a channel you have not joined and refuses "read" there', async () => {
      const ch = await mkChannel(w.dev);
      await say(w.dev, ch.id, 'hello');
      expect(await unread(w.pm, ch.id)).toBe(0);
      expect((await w.pm.b.post(`${org()}/channels/${ch.id}/read`)).status).toBe(403);
    });

    it('reports the time of the last message', async () => {
      const ch = await mkChannel(w.dev);
      const first = await w.dev.b.get(`${org()}/channels/${ch.id}`);
      expect(first.body.channel.lastMessageAt).toBeNull();
      const msg = await say(w.dev, ch.id, 'hello');
      const after = await w.dev.b.get(`${org()}/channels/${ch.id}`);
      expect(after.body.channel.lastMessageAt).toBe(msg.createdAt);
    });
  });

  describe('database rules (the last line of defence)', () => {
    it('refuses a reply that points into another channel', async () => {
      const a = await mkChannel(w.dev, { name: 'a' });
      const b = await mkChannel(w.dev, { name: 'b' });
      const parent = await say(w.dev, a.id, 'in a');
      await expect(
        prisma.message.create({
          data: {
            organizationId: w.org.id,
            channelId: b.id,
            authorId: w.dev.id,
            body: 'x',
            parentId: parent.id,
          },
        }),
      ).rejects.toThrow();
    });

    it("refuses a message whose organization differs from its channel's", async () => {
      const a = await mkChannel(w.dev, { name: 'a' });
      await expect(
        prisma.message.create({
          data: { organizationId: w.otherOrg.id, channelId: a.id, authorId: w.dev.id, body: 'x' },
        }),
      ).rejects.toThrow();
    });

    it('refuses over-long text and deleted messages that still hold text', async () => {
      const a = await mkChannel(w.dev, { name: 'a' });
      const data = { organizationId: w.org.id, channelId: a.id, authorId: w.dev.id };
      await expect(
        prisma.message.create({ data: { ...data, body: 'x'.repeat(4001) } }),
      ).rejects.toThrow();
      await expect(
        prisma.message.create({ data: { ...data, body: 'still here', deletedAt: new Date() } }),
      ).rejects.toThrow();
    });
  });
});
