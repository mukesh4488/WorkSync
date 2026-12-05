import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { NotificationEventHandler } from '../src/notifications/notification-event-handler';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConnection } from '../src/queue/queue-connection';
import { OrgChangeRelay } from '../src/realtime/org-change-relay';
import { createTestApp, resetDatabase } from './helpers';
import { TestUser } from './org-helpers';
import { API, buildWorld, World } from './project-helpers';

const SECRET = 'Secret acquisition plan';

/** Chat mention notifications (Phase 11, slice 4), end to end with the real queue and worker. */
describe('Chat mention notifications (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let dispatcher: OutboxDispatcher;
  let worker: OutboxWorker;
  let relay: OrgChangeRelay;
  let announced: string[];
  let w: World;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    dispatcher = app.get(OutboxDispatcher);
    worker = app.get(OutboxWorker);
    relay = app.get(OrgChangeRelay);
    await resetDatabase(app);
    w = await buildWorld(app);
    worker.start();
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await worker.stop();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    await app.close();
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    announced = [];
    jest.spyOn(relay, 'publishNotification').mockImplementation(async (to) => {
      announced.push(to);
    });
    await prisma.channel.deleteMany();
    await prisma.notification.deleteMany();
    await prisma.notificationPreference.deleteMany();
    await prisma.outboxEvent.deleteMany();
    await app.get(QueueConnection).queue.obliterate({ force: true });
  });

  const org = (id = w.org.id) => `${API}/organizations/${id}`;
  const inbox = (id = w.org.id) => `${org(id)}/notifications`;
  const settle = async (ms = 700) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await dispatcher.dispatchBatch();
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const notes = () => prisma.notification.findMany({ orderBy: { id: 'asc' } });
  const who = (rows: { recipientId: string }[]) => rows.map((r) => r.recipientId).sort();
  const sorted = (...u: TestUser[]) => u.map((x) => x.id).sort();

  const publicChannel = async (...joiners: TestUser[]) => {
    const res = await w.dev.b
      .post(`${org()}/channels`)
      .send({
        workspaceId: w.workspace.id,
        type: 'PUBLIC',
        name: `general-${randomUUID().slice(0, 6)}`,
      })
      .expect(201);
    for (const u of joiners)
      await u.b.post(`${org()}/channels/${res.body.channel.id}/join`).expect(200);
    return res.body.channel.id as string;
  };
  const privateChannel = async (...members: TestUser[]) => {
    const res = await w.dev.b
      .post(`${org()}/channels`)
      .send({
        workspaceId: w.workspace.id,
        type: 'PRIVATE',
        name: `secret-${randomUUID().slice(0, 6)}`,
      })
      .expect(201);
    const id = res.body.channel.id as string;
    if (members.length) {
      await w.dev.b
        .post(`${org()}/channels/${id}/members`)
        .send({ userIds: members.map((m) => m.id) })
        .expect(200);
    }
    return id;
  };
  const say = async (channelId: string, mentions: TestUser[], user = w.dev, body = 'hello') => {
    const res = await user.b
      .post(`${org()}/channels/${channelId}/messages`)
      .send({ body, mentions: mentions.map((m) => m.id) })
      .expect(201);
    return res.body.message.id as string;
  };
  const edit = (channelId: string, messageId: string, mentions: TestUser[], user = w.dev) =>
    user.b
      .patch(`${org()}/channels/${channelId}/messages/${messageId}`)
      .send({ body: 'edited', mentions: mentions.map((m) => m.id) })
      .expect(200);

  describe('creating a message', () => {
    it('notifies each mentioned member of a public channel, but not the author', async () => {
      const ch = await publicChannel(w.pm, w.member);
      const msg = await say(ch, [w.pm, w.member, w.dev]); // the author mentions themself too
      await settle();
      const rows = await notes();
      expect(who(rows)).toEqual(sorted(w.pm, w.member));
      expect(rows[0]).toMatchObject({
        type: 'CHAT_MENTION',
        actorId: w.dev.id,
        ref: { channelId: ch, messageId: msg },
      });
      expect(announced.sort()).toEqual(sorted(w.pm, w.member));
    });

    it('does nothing for a self-mention alone, or for a message with no mentions', async () => {
      const ch = await publicChannel();
      await say(ch, [w.dev]);
      await say(ch, []);
      await settle();
      expect(await notes()).toHaveLength(0);
      expect(await prisma.outboxEvent.count({ where: { type: 'notification.chat_mention' } })).toBe(
        0,
      );
    });

    it('notifies only people who are in a private channel; others cannot be reached', async () => {
      const ch = await privateChannel(w.member);
      await say(ch, [w.member, w.pm]); // pm is not in the channel: the mention is dropped
      await settle();
      expect(who(await notes())).toEqual([w.member.id]);
      expect((await w.pm.b.get(inbox())).body.notifications).toHaveLength(0);
    });

    it('works in a direct message', async () => {
      const dm = (await w.dev.b.post(`${org()}/direct-messages`).send({ userId: w.member.id })).body
        .channel.id as string;
      await say(dm, [w.member]);
      await settle();
      expect(who(await notes())).toEqual([w.member.id]);
    });

    it('respects preferences and organization membership', async () => {
      const ch = await publicChannel(w.pm, w.member, w.admin);
      await w.pm.b
        .put(`${inbox()}/preferences`)
        .send({ preferences: [{ type: 'CHAT_MENTION', inApp: false }] })
        .expect(200);
      await say(ch, [w.pm, w.member, w.admin]);
      await prisma.organizationMember.deleteMany({
        where: { organizationId: w.org.id, userId: w.admin.id },
      });
      try {
        await settle();
        expect(who(await notes())).toEqual([w.member.id]);
      } finally {
        await prisma.organizationMember.create({
          data: { organizationId: w.org.id, userId: w.admin.id, role: 'ADMIN' },
        });
      }
    });
  });

  describe('editing a message', () => {
    it('notifies only newly added people, never the ones already told', async () => {
      const ch = await publicChannel(w.pm, w.member);
      const msg = await say(ch, [w.pm]);
      await settle();
      await edit(ch, msg, [w.pm, w.member]);
      await settle();
      const rows = await notes();
      expect(who(rows)).toEqual(sorted(w.pm, w.member));
      expect(announced.sort()).toEqual(sorted(w.pm, w.member));
      // and only the newly added person was queued by the edit (one message each, not three)
      expect(await prisma.outboxEvent.count({ where: { type: 'notification.chat_mention' } })).toBe(
        2,
      );
    });

    it('hides the notification of a removed mention, and shows it again if re-added (never doubled)', async () => {
      const ch = await publicChannel(w.pm);
      const msg = await say(ch, [w.pm]);
      await settle();
      expect((await w.pm.b.get(`${inbox()}/unread-count`)).body.count).toBe(1);

      await edit(ch, msg, []);
      await settle();
      let list = await w.pm.b.get(inbox());
      expect(list.body.notifications).toEqual([
        { id: expect.any(String), available: false, createdAt: expect.any(String), readAt: null },
      ]);
      expect((await w.pm.b.get(`${inbox()}/unread-count`)).body.count).toBe(0);

      await edit(ch, msg, [w.pm]);
      await settle();
      expect(await notes()).toHaveLength(1);
      list = await w.pm.b.get(inbox());
      expect(list.body.notifications[0].available).toBe(true);
    });

    it('does not notify someone whose mention was removed before the worker ran', async () => {
      const ch = await publicChannel(w.pm, w.member);
      const msg = await say(ch, [w.pm, w.member]);
      await edit(ch, msg, [w.member]); // pm removed straight away
      await settle();
      expect(who(await notes())).toEqual([w.member.id]);
    });
  });

  describe('duplicates', () => {
    it('makes one notification and one live hint when the message is delivered again', async () => {
      const ch = await publicChannel(w.pm);
      await say(ch, [w.pm]);
      await settle();
      const row = await prisma.outboxEvent.findFirstOrThrow({
        where: { type: 'notification.chat_mention' },
      });
      const handler = app.get(NotificationEventHandler);
      const m = {
        id: row.id,
        organizationId: row.organizationId,
        type: row.type,
        payload: row.payload,
        attempt: 1,
      };
      await Promise.all([1, 2, 3].map(() => handler.chatMention(m)));
      const queue = app.get(QueueConnection).queue;
      await Promise.all(
        [1, 2].map((i) =>
          queue.add(row.type, { outboxId: row.id }, { jobId: `again-${i}`, attempts: 3 }),
        ),
      );
      await settle(500);
      expect(await notes()).toHaveLength(1);
      expect(announced).toHaveLength(1);
      expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
    });
  });

  describe('access when reading', () => {
    it('hides it when the person is removed from a private channel, or the message is deleted', async () => {
      const ch = await privateChannel(w.member, w.pm);
      const a = await say(ch, [w.member]);
      await say(ch, [w.pm]);
      await settle();
      expect((await w.member.b.get(`${inbox()}/unread-count`)).body.count).toBe(1);

      await w.dev.b.delete(`${org()}/channels/${ch}/members/${w.member.id}`).expect(204);
      const seen = await w.member.b.get(inbox());
      expect(seen.body.notifications).toEqual([
        { id: expect.any(String), available: false, createdAt: expect.any(String), readAt: null },
      ]);
      expect((await w.member.b.get(`${inbox()}/unread-count`)).body.count).toBe(0);

      await w.dev.b.delete(`${org()}/channels/${ch}/messages/${a}`).expect(204);
      expect((await w.pm.b.get(inbox())).body.notifications[0].available).toBe(true); // other message
      const del = (
        await prisma.message.findMany({ where: { channelId: ch }, orderBy: { id: 'asc' } })
      )[1]!;
      await w.dev.b.delete(`${org()}/channels/${ch}/messages/${del.id}`).expect(204);
      expect((await w.pm.b.get(inbox())).body.notifications[0].available).toBe(false);
    });

    it('does not notify someone removed from the channel before the worker ran', async () => {
      const ch = await privateChannel(w.member);
      await say(ch, [w.member]);
      await w.dev.b.delete(`${org()}/channels/${ch}/members/${w.member.id}`).expect(204);
      await settle();
      expect(await notes()).toHaveLength(0);
    });

    it('never puts message text in the queue, the notification or the API output', async () => {
      const ch = await privateChannel(w.member);
      await say(ch, [w.member], w.dev, SECRET);
      await settle();
      const outbox = JSON.stringify(await prisma.outboxEvent.findMany());
      expect(outbox).not.toContain(SECRET);
      expect(JSON.stringify(await notes())).not.toContain(SECRET);
      const res = await w.member.b.get(inbox());
      expect(res.body.notifications[0]).toMatchObject({
        available: true,
        type: 'CHAT_MENTION',
        ref: { channelId: ch },
      });
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
    });
  });

  describe('organization isolation', () => {
    it('refuses a message that names another organization, and never shows another organization’s chat', async () => {
      const ch = await publicChannel(w.pm);
      const msg = await say(ch, [w.pm]);
      await settle();
      await prisma.notification.deleteMany();
      const row = await prisma.outboxEvent.findFirstOrThrow({
        where: { type: 'notification.chat_mention' },
      });
      await app.get(NotificationEventHandler).chatMention({
        id: randomUUID(),
        organizationId: w.otherOrg.id, // wrong tenant
        type: row.type,
        payload: row.payload,
        attempt: 1,
      });
      expect(await notes()).toHaveLength(0);

      // even when the mentioned person is ALSO a member of that other organization
      await prisma.organizationMember.create({
        data: { organizationId: w.otherOrg.id, userId: w.pm.id, role: 'MEMBER' },
      });
      try {
        await app.get(NotificationEventHandler).chatMention({
          id: randomUUID(),
          organizationId: w.otherOrg.id,
          type: row.type,
          payload: row.payload,
          attempt: 1,
        });
        expect(await notes()).toHaveLength(0);
      } finally {
        await prisma.organizationMember.deleteMany({
          where: { organizationId: w.otherOrg.id, userId: w.pm.id },
        });
      }

      // a notification row that points at this organization's message, filed under another one
      await prisma.notification.create({
        data: {
          organizationId: w.otherOrg.id,
          recipientId: w.outsider.id,
          type: 'CHAT_MENTION',
          ref: { channelId: ch, messageId: msg },
          dedupeKey: randomUUID(),
        },
      });
      expect((await w.outsider.b.get(inbox(w.otherOrg.id))).body.notifications).toEqual([
        { id: expect.any(String), available: false, createdAt: expect.any(String), readAt: null },
      ]);
      expect((await w.outsider.b.get(inbox())).status).toBeGreaterThanOrEqual(403);
    });
  });
});
