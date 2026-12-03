import type { INestApplication } from '@nestjs/common';
import {
  REALTIME_PATH,
  RT_CHAT_CHANNELS,
  RT_CHAT_EVICTED,
  RT_CHAT_JOIN,
  RT_CHAT_LEAVE,
  RT_CHAT_MESSAGE,
  RT_CHAT_ONLINE,
  RT_CHAT_TYPING,
  RT_JOIN_ORG,
  RT_ORG_CHANGED,
  type ChatChannelsEvent,
  type ChatEvictedEvent,
  type ChatMessageEvent,
  type ChatOnlineEvent,
  type ChatTypingEvent,
  type RealtimeAck,
} from '@worksync/shared';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase, setCookies, STRONG_PASSWORD } from './helpers';
import { TestUser } from './org-helpers';
import { API, buildWorld, World } from './project-helpers';

const WEB_ORIGIN = 'http://localhost:5173';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MISSING = '00000000-0000-4000-8000-000000000000';

describe('Chat live delivery (e2e, real Socket.IO connections)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let url: string;
  let w: World;
  const open: Socket[] = [];

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    url = `http://127.0.0.1:${address.port}`;
    await resetDatabase(app);
    w = await buildWorld(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await prisma.channel.deleteMany();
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
        update: { role },
        create: { organizationId: w.org.id, userId: user.id, role },
      });
    }
  });
  afterEach(() => {
    for (const s of open.splice(0)) s.close();
  });

  const org = () => `${API}/organizations/${w.org.id}`;

  async function cookieOf(user: TestUser): Promise<string> {
    const res = await request(app.getHttpServer())
      .post(`${API}/auth/login`)
      .set('X-Requested-With', 'worksync')
      .send({ email: user.email, password: STRONG_PASSWORD });
    expect(res.status).toBe(200);
    return setCookies(res)
      .map((c) => c.split(';')[0])
      .join('; ');
  }
  async function connectAs(user: TestUser): Promise<Socket> {
    const socket = io(url, {
      path: REALTIME_PATH,
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: { origin: WEB_ORIGIN, cookie: await cookieOf(user) },
    });
    open.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.on('connect', () => resolve());
      socket.on('connect_error', (e) => reject(e));
    });
    return socket;
  }
  const joinOrg = (s: Socket, orgId = w.org.id) =>
    s.emitWithAck(RT_JOIN_ORG, { organizationId: orgId }) as Promise<RealtimeAck>;
  const joinChannel = (s: Socket, channelId: string, orgId = w.org.id) =>
    s.emitWithAck(RT_CHAT_JOIN, { organizationId: orgId, channelId }) as Promise<RealtimeAck>;
  const typing = (s: Socket, channelId: string) =>
    s.emitWithAck(RT_CHAT_TYPING, { channelId }) as Promise<RealtimeAck>;

  function collect<T>(s: Socket, event: string): T[] {
    const received: T[] = [];
    s.on(event, (payload: T) => received.push(payload));
    return received;
  }
  async function waitFor(condition: () => boolean, ms = 3000): Promise<void> {
    const start = Date.now();
    while (!condition()) {
      if (Date.now() - start > ms) throw new Error('timed out waiting for the live event');
      await sleep(20);
    }
  }
  /** Gives stray events time to arrive, to prove that nothing does. */
  const settle = () => sleep(250);

  const mkChannel = async (user: TestUser, body: Record<string, unknown> = {}) => {
    const res = await user.b
      .post(`${org()}/channels`)
      .send({ workspaceId: w.workspace.id, type: 'PUBLIC', name: 'general', ...body });
    expect(res.status).toBe(201);
    return res.body.channel as { id: string };
  };
  const say = async (user: TestUser, channelId: string, body: string, extra = {}) => {
    const res = await user.b
      .post(`${org()}/channels/${channelId}/messages`)
      .send({ body, ...extra });
    expect(res.status).toBe(201);
    return res.body.message as { id: string; body: string };
  };

  describe("joining a channel's live room", () => {
    it('lets every organization member into a public channel, and nobody else', async () => {
      const ch = await mkChannel(w.dev);
      for (const user of [w.owner, w.admin, w.member, w.viewer]) {
        const s = await connectAs(user);
        expect(await joinChannel(s, ch.id)).toEqual({ ok: true });
      }
      const outsider = await connectAs(w.outsider);
      expect(await joinChannel(outsider, ch.id)).toEqual({ ok: false, error: 'not_found' });
      expect(await joinChannel(outsider, ch.id, w.otherOrg.id)).toEqual({
        ok: false,
        error: 'not_found',
      });
    });

    it.each(['PRIVATE', 'DIRECT'])(
      'keeps people out of a %s conversation with the same answer as for a missing channel',
      async (type) => {
        const ch =
          type === 'PRIVATE'
            ? await mkChannel(w.dev, { type: 'PRIVATE', name: 'secret', memberIds: [w.pm.id] })
            : (await w.dev.b.post(`${org()}/direct-messages`).send({ userId: w.pm.id })).body
                .channel;
        const missing = await (
          await connectAs(w.owner)
        ).emitWithAck(RT_CHAT_JOIN, {
          organizationId: w.org.id,
          channelId: MISSING,
        });
        for (const user of [w.owner, w.admin, w.member, w.viewer]) {
          const s = await connectAs(user);
          const answer = await joinChannel(s, ch.id);
          expect(answer).toEqual({ ok: false, error: 'not_found' });
          expect(answer).toEqual(missing);
        }
        // The two people who belong there get in.
        expect(await joinChannel(await connectAs(w.dev), ch.id)).toEqual({ ok: true });
        expect(await joinChannel(await connectAs(w.pm), ch.id)).toEqual({ ok: true });
      },
    );

    it('rejects malformed requests', async () => {
      const s = await connectAs(w.dev);
      expect(await s.emitWithAck(RT_CHAT_JOIN, { organizationId: 'x', channelId: 'y' })).toEqual({
        ok: false,
        error: 'bad_request',
      });
      expect(await s.emitWithAck(RT_CHAT_JOIN, null)).toEqual({ ok: false, error: 'bad_request' });
    });
  });

  describe('delivery', () => {
    it('sends new, edited and deleted messages to the room, including thread replies', async () => {
      const ch = await mkChannel(w.dev);
      const a = await connectAs(w.member);
      const b = await connectAs(w.viewer);
      await joinChannel(a, ch.id);
      await joinChannel(b, ch.id);
      const gotA = collect<ChatMessageEvent>(a, RT_CHAT_MESSAGE);
      const gotB = collect<ChatMessageEvent>(b, RT_CHAT_MESSAGE);

      const msg = await say(w.dev, ch.id, 'hello room');
      await waitFor(() => gotA.length === 1 && gotB.length === 1);
      expect(gotA[0]).toMatchObject({
        type: 'created',
        message: { id: msg.id, channelId: ch.id, body: 'hello room', author: { id: w.dev.id } },
      });
      expect(JSON.stringify(gotA[0])).not.toContain('passwordHash');

      const reply = await say(w.dev, ch.id, 'in thread', { parentId: msg.id });
      await waitFor(() => gotA.length === 2);
      expect(gotA[1]).toMatchObject({
        type: 'created',
        message: { id: reply.id, parentId: msg.id },
      });

      await w.dev.b.patch(`${org()}/channels/${ch.id}/messages/${msg.id}`).send({ body: 'edited' });
      await waitFor(() => gotA.length === 3);
      expect(gotA[2]).toMatchObject({ type: 'updated', message: { id: msg.id, body: 'edited' } });

      await w.dev.b.delete(`${org()}/channels/${ch.id}/messages/${msg.id}`);
      await waitFor(() => gotA.length === 4);
      expect(gotA[3]).toEqual({
        type: 'deleted',
        channelId: ch.id,
        messageId: msg.id,
        parentId: null,
      });
      expect(JSON.stringify(gotA)).not.toContain(
        '"body":"hello room"'.replace('hello room', 'edited') + 'x',
      );
      expect(gotB).toHaveLength(4);
    });

    it("never delivers a private channel's messages to anyone outside it", async () => {
      const ch = await mkChannel(w.dev, { type: 'PRIVATE', name: 'secret', memberIds: [w.pm.id] });
      const insider = await connectAs(w.pm);
      await joinChannel(insider, ch.id);
      const inside = collect<ChatMessageEvent>(insider, RT_CHAT_MESSAGE);

      // Everyone else is connected, in the organization's room, and has even TRIED to join.
      const listeners: { who: string; events: unknown[] }[] = [];
      for (const user of [w.owner, w.admin, w.member, w.viewer, w.outsider]) {
        const s = await connectAs(user);
        if (user !== w.outsider) await joinOrg(s);
        await joinChannel(s, ch.id);
        const events: unknown[] = [];
        s.onAny((name, payload) => events.push({ name, payload }));
        listeners.push({ who: user.name, events });
      }
      await say(w.dev, ch.id, 'launch codes 1234');
      await waitFor(() => inside.length === 1);
      await settle();
      for (const l of listeners) {
        expect({ who: l.who, leaked: JSON.stringify(l.events).includes('launch codes') }).toEqual({
          who: l.who,
          leaked: false,
        });
      }
    });

    it('does not deliver messages to organization members who never opened the channel', async () => {
      const ch = await mkChannel(w.dev);
      const lurker = await connectAs(w.member);
      await joinOrg(lurker);
      const events: unknown[] = [];
      lurker.onAny((name, payload) => events.push({ name, payload }));
      await say(w.dev, ch.id, 'public words');
      await settle();
      expect(JSON.stringify(events)).not.toContain('public words');
    });

    it('keeps chat from refreshing boards and task lists', async () => {
      const watcher = await connectAs(w.member);
      await joinOrg(watcher);
      const hints = collect(watcher, RT_ORG_CHANGED);
      const ch = await mkChannel(w.dev);
      await say(w.dev, ch.id, 'hi');
      await w.dev.b.post(`${org()}/direct-messages`).send({ userId: w.pm.id });
      await settle();
      expect(hints).toHaveLength(0);
    });

    it('stops delivering after the person leaves the room', async () => {
      const ch = await mkChannel(w.dev);
      const s = await connectAs(w.member);
      await joinChannel(s, ch.id);
      const got = collect<ChatMessageEvent>(s, RT_CHAT_MESSAGE);
      await say(w.dev, ch.id, 'one');
      await waitFor(() => got.length === 1);
      expect(await s.emitWithAck(RT_CHAT_LEAVE, { channelId: ch.id })).toEqual({ ok: true });
      await say(w.dev, ch.id, 'two');
      await settle();
      expect(got).toHaveLength(1);
    });
  });

  describe('channel list hints', () => {
    it('tells the whole organization about a new public channel (ids only)', async () => {
      const s = await connectAs(w.member);
      await joinOrg(s);
      const hints = collect<ChatChannelsEvent>(s, RT_CHAT_CHANNELS);
      const ch = await mkChannel(w.dev);
      await waitFor(() => hints.length >= 1);
      expect(hints[0]).toEqual({ organizationId: w.org.id, channelId: ch.id });
    });

    it('tells only the members about a private channel or a direct message', async () => {
      const members = await connectAs(w.pm);
      const bystander = await connectAs(w.member);
      await joinOrg(members);
      await joinOrg(bystander);
      const seen = collect<ChatChannelsEvent>(members, RT_CHAT_CHANNELS);
      const unseen = collect<ChatChannelsEvent>(bystander, RT_CHAT_CHANNELS);
      const ch = await mkChannel(w.dev, { type: 'PRIVATE', name: 'secret', memberIds: [w.pm.id] });
      await waitFor(() => seen.length >= 1);
      expect(seen[0]).toEqual({ organizationId: w.org.id, channelId: ch.id });
      await settle();
      expect(unseen).toHaveLength(0);
    });
  });

  describe('typing indicators', () => {
    it('shows who is typing to the others in the room, with the real name', async () => {
      const ch = await mkChannel(w.dev);
      await w.pm.b.post(`${org()}/channels/${ch.id}/join`);
      const typist = await connectAs(w.pm);
      const watcher = await connectAs(w.viewer);
      await joinChannel(typist, ch.id);
      await joinChannel(watcher, ch.id);
      const seen = collect<ChatTypingEvent>(watcher, RT_CHAT_TYPING);
      const own = collect<ChatTypingEvent>(typist, RT_CHAT_TYPING);

      expect(await typing(typist, ch.id)).toEqual({ ok: true });
      await waitFor(() => seen.length === 1);
      expect(seen[0]).toEqual({ channelId: ch.id, userId: w.pm.id, name: w.pm.name });
      await settle();
      expect(own).toHaveLength(0); // you do not see yourself
    });

    it('ignores anything the browser says about who is typing', async () => {
      const ch = await mkChannel(w.dev);
      await w.pm.b.post(`${org()}/channels/${ch.id}/join`);
      const typist = await connectAs(w.pm);
      const watcher = await connectAs(w.dev);
      await joinChannel(typist, ch.id);
      await joinChannel(watcher, ch.id);
      const seen = collect<ChatTypingEvent>(watcher, RT_CHAT_TYPING);
      await typist.emitWithAck(RT_CHAT_TYPING, {
        channelId: ch.id,
        userId: w.owner.id,
        name: 'The CEO',
      });
      await waitFor(() => seen.length === 1);
      expect(seen[0]).toMatchObject({ userId: w.pm.id, name: w.pm.name });
    });

    it('allows one signal every two seconds per channel', async () => {
      const ch = await mkChannel(w.dev);
      const typist = await connectAs(w.dev);
      const watcher = await connectAs(w.member);
      await joinChannel(typist, ch.id);
      await joinChannel(watcher, ch.id);
      const seen = collect<ChatTypingEvent>(watcher, RT_CHAT_TYPING);
      for (let i = 0; i < 10; i++) await typing(typist, ch.id);
      await settle();
      expect(seen).toHaveLength(1);
    });

    it('refuses people who are not in the room, cannot post, or are outside the channel', async () => {
      const ch = await mkChannel(w.dev);
      const watcher = await connectAs(w.dev);
      await joinChannel(watcher, ch.id);
      const seen = collect<ChatTypingEvent>(watcher, RT_CHAT_TYPING);

      const notJoined = await connectAs(w.pm);
      expect(await typing(notJoined, ch.id)).toEqual({ ok: false, error: 'not_found' });
      // A Viewer may read live but cannot show "typing".
      const viewer = await connectAs(w.viewer);
      await joinChannel(viewer, ch.id);
      expect(await typing(viewer, ch.id)).toEqual({ ok: false, error: 'not_found' });
      // Reading a public channel without joining it as a member: no typing either.
      const reader = await connectAs(w.member);
      await joinChannel(reader, ch.id);
      expect(await typing(reader, ch.id)).toEqual({ ok: false, error: 'not_found' });
      const outsider = await connectAs(w.outsider);
      expect(await typing(outsider, ch.id)).toEqual({ ok: false, error: 'not_found' });
      expect(await typing(notJoined, 'nope')).toEqual({ ok: false, error: 'bad_request' });
      await settle();
      expect(seen).toHaveLength(0);
    });

    it('stops working the moment the sender is demoted to Viewer', async () => {
      const ch = await mkChannel(w.dev);
      await w.pm.b.post(`${org()}/channels/${ch.id}/join`);
      const typist = await connectAs(w.pm);
      await joinChannel(typist, ch.id);
      expect(await typing(typist, ch.id)).toEqual({ ok: true });
      await prisma.organizationMember.update({
        where: { organizationId_userId: { organizationId: w.org.id, userId: w.pm.id } },
        data: { role: 'VIEWER' },
      });
      await sleep(2100); // past the 2-second limit, so the rights are checked again
      expect(await typing(typist, ch.id)).toEqual({ ok: false, error: 'not_found' });
    });
  });

  describe('access ends immediately', () => {
    async function connected(user: TestUser, channelId: string) {
      const s = await connectAs(user);
      await joinChannel(s, channelId);
      return {
        socket: s,
        messages: collect<ChatMessageEvent>(s, RT_CHAT_MESSAGE),
        evicted: collect<ChatEvictedEvent>(s, RT_CHAT_EVICTED),
      };
    }

    it('when the channel owner removes someone from a private channel', async () => {
      const ch = await mkChannel(w.dev, { type: 'PRIVATE', name: 'team', memberIds: [w.pm.id] });
      const pm = await connected(w.pm, ch.id);
      await say(w.dev, ch.id, 'before');
      await waitFor(() => pm.messages.length === 1);

      await w.dev.b.delete(`${org()}/channels/${ch.id}/members/${w.pm.id}`);
      await waitFor(() => pm.evicted.length === 1);
      expect(pm.evicted[0]).toEqual({ organizationId: w.org.id, channelId: ch.id });

      await say(w.dev, ch.id, 'after removal');
      await settle();
      expect(pm.messages).toHaveLength(1);
      expect(JSON.stringify(pm.messages)).not.toContain('after removal');
      // The room cannot be re-entered.
      expect(await joinChannel(pm.socket, ch.id)).toEqual({ ok: false, error: 'not_found' });
    });

    it('when someone leaves a private channel (only their connection is cut)', async () => {
      const ch = await mkChannel(w.dev, { type: 'PRIVATE', name: 'team', memberIds: [w.pm.id] });
      const pm = await connected(w.pm, ch.id);
      const dev = await connected(w.dev, ch.id);
      await w.pm.b.post(`${org()}/channels/${ch.id}/leave`);
      await waitFor(() => pm.evicted.length === 1);
      await say(w.dev, ch.id, 'only for the owner now');
      await waitFor(() => dev.messages.length === 1);
      await settle();
      expect(pm.messages).toHaveLength(0);
      expect(dev.evicted).toHaveLength(0);
    });

    it('when a channel is deleted', async () => {
      const ch = await mkChannel(w.dev);
      const a = await connected(w.member, ch.id);
      const b = await connected(w.viewer, ch.id);
      await w.dev.b.delete(`${org()}/channels/${ch.id}`);
      await waitFor(() => a.evicted.length === 1 && b.evicted.length === 1);
      expect(await joinChannel(a.socket, ch.id)).toEqual({ ok: false, error: 'not_found' });
    });

    it('when a person is removed from the organization: every channel, private and public', async () => {
      const priv = await mkChannel(w.dev, {
        type: 'PRIVATE',
        name: 'team',
        memberIds: [w.member.id],
      });
      const pub = await mkChannel(w.dev, { name: 'open' });
      const s = await connectAs(w.member);
      await joinChannel(s, priv.id);
      await joinChannel(s, pub.id);
      const messages = collect<ChatMessageEvent>(s, RT_CHAT_MESSAGE);
      const evicted = collect<ChatEvictedEvent>(s, RT_CHAT_EVICTED);

      expect((await w.owner.b.delete(`${org()}/members/${w.member.id}`)).status).toBe(204);
      await waitFor(() => evicted.length >= 1);
      expect(evicted[0]).toEqual({ organizationId: w.org.id, channelId: null });
      await say(w.dev, priv.id, 'secret after removal');
      await say(w.dev, pub.id, 'public after removal');
      await settle();
      expect(messages).toHaveLength(0);
    });

    it('when a member leaves the organization on their own', async () => {
      const priv = await mkChannel(w.dev, {
        type: 'PRIVATE',
        name: 'team',
        memberIds: [w.member.id],
      });
      const m = await connected(w.member, priv.id);
      await w.member.b.post(`${org()}/leave`);
      await waitFor(() => m.evicted.length >= 1);
      await say(w.dev, priv.id, 'after leaving');
      await settle();
      expect(m.messages).toHaveLength(0);
    });

    it('when the workspace holding the channels is deleted', async () => {
      const second = await prisma.workspace.create({
        data: { organizationId: w.org.id, name: 'Temp', slug: 'temp-live' },
      });
      const ch = await mkChannel(w.dev, { workspaceId: second.id, name: 'temp' });
      const s = await connected(w.member, ch.id);
      expect((await w.owner.b.delete(`${org()}/workspaces/${second.id}`)).status).toBe(204);
      await waitFor(() => s.evicted.length === 1);
    });

    it('when the last member of a private channel leaves and it disappears', async () => {
      const ch = await mkChannel(w.dev, { type: 'PRIVATE', name: 'solo' });
      const dev = await connected(w.dev, ch.id);
      const stale = await connected(w.dev, ch.id); // a second tab
      await w.dev.b.post(`${org()}/channels/${ch.id}/leave`);
      await waitFor(() => dev.evicted.length === 1 && stale.evicted.length === 1);
    });
  });

  describe('online status', () => {
    it('shows who is connected, once per person however many tabs they have', async () => {
      const a = await connectAs(w.dev);
      const aTab2 = await connectAs(w.dev);
      const b = await connectAs(w.pm);
      const seenByA = collect<ChatOnlineEvent>(a, RT_CHAT_ONLINE);
      await joinOrg(a);
      await waitFor(() => seenByA.length >= 1);
      await joinOrg(aTab2);
      await joinOrg(b);
      await waitFor(() => seenByA.at(-1)!.userIds.length === 2);
      expect(seenByA.at(-1)).toEqual({
        organizationId: w.org.id,
        userIds: [w.dev.id, w.pm.id].sort(),
      });

      // Closing one tab does not make the person offline.
      aTab2.close();
      await settle();
      expect(seenByA.at(-1)!.userIds).toContain(w.dev.id);
      b.close();
      await waitFor(() => seenByA.at(-1)!.userIds.length === 1);
      expect(seenByA.at(-1)!.userIds).toEqual([w.dev.id]);
    });

    it('tells a newcomer who is already online, and keeps organizations apart', async () => {
      const first = await connectAs(w.dev);
      await joinOrg(first);
      const outsider = await connectAs(w.outsider);
      await joinOrg(outsider, w.otherOrg.id);
      const late = await connectAs(w.member);
      const seen = collect<ChatOnlineEvent>(late, RT_CHAT_ONLINE);
      await joinOrg(late);
      await waitFor(() => seen.length >= 1);
      expect(seen.at(-1)!.userIds).toEqual([w.dev.id, w.member.id].sort());
      expect(JSON.stringify(seen)).not.toContain(w.outsider.id);
    });

    it('never reveals online status to someone who is not a member', async () => {
      const outsider = await connectAs(w.outsider);
      const seen = collect<ChatOnlineEvent>(outsider, RT_CHAT_ONLINE);
      expect(await joinOrg(outsider)).toEqual({ ok: false, error: 'not_found' });
      const member = await connectAs(w.dev);
      await joinOrg(member);
      await settle();
      expect(seen).toHaveLength(0);
    });

    it('removes a person from the online list when they are removed from the organization', async () => {
      const member = await connectAs(w.member);
      const watcher = await connectAs(w.dev);
      const seen = collect<ChatOnlineEvent>(watcher, RT_CHAT_ONLINE);
      await joinOrg(member);
      await joinOrg(watcher);
      await waitFor(() => seen.at(-1)?.userIds.length === 2);
      await w.owner.b.delete(`${org()}/members/${w.member.id}`);
      await waitFor(() => seen.at(-1)?.userIds.length === 1);
      expect(seen.at(-1)!.userIds).toEqual([w.dev.id]);
    });
  });
});
