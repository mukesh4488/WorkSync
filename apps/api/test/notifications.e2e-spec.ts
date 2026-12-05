import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { NotificationRef, NotificationType } from '@worksync/shared';
import { NotificationAccess } from '../src/notifications/notification-access';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, World } from './project-helpers';

/** Notifications foundation (Phase 11, slice 1): idempotent, tenant-safe, privacy-checked. */
describe('Notifications foundation (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let service: NotificationsService;
  let access: NotificationAccess;
  let w: World;
  /** Which refs the fake access rule lets people open (empty = nobody; fail closed). */
  let allowed: Set<string>;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    service = app.get(NotificationsService);
    access = app.get(NotificationAccess);
    await resetDatabase(app);
    w = await buildWorld(app);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    await prisma.notification.deleteMany();
    await prisma.notificationPreference.deleteMany();
    allowed = new Set();
    jest
      .spyOn(access, 'canOpen')
      .mockImplementation(async (who, _type, ref) =>
        allowed.has(`${who.userId}:${JSON.stringify(ref)}`),
      );
  });

  const base = (orgId = w.org.id) => `${API}/organizations/${orgId}/notifications`;
  const ref = (): NotificationRef<'TASK_ASSIGNED'> => ({
    taskId: randomUUID(),
    projectId: randomUUID(),
  });
  const send = (
    over: Partial<{
      recipientId: string;
      actorId: string | null;
      type: NotificationType;
      ref: NotificationRef;
      dedupeKey: string;
      organizationId: string;
    }> = {},
  ) =>
    prisma.$transaction(
      async (tx) =>
        (await service.notify(tx, {
          organizationId: w.org.id,
          recipientId: w.member.id,
          actorId: w.admin.id,
          type: 'TASK_ASSIGNED',
          ref: ref(),
          dedupeKey: randomUUID(),
          ...over,
        })) !== null,
    );
  const open = (userId: string, r: unknown) => allowed.add(`${userId}:${JSON.stringify(r)}`);

  describe('creating (idempotent and tenant-safe)', () => {
    it('stores one notification, with ids only', async () => {
      const r = ref();
      expect(await send({ ref: r })).toBe(true);
      const row = await prisma.notification.findFirstOrThrow();
      expect(row.ref).toEqual(r);
      expect(row.readAt).toBeNull();
      expect(Object.keys(row.ref as object).sort()).toEqual(['projectId', 'taskId']);
    });

    it('creates nothing the second time for the same key, even at once', async () => {
      const dedupeKey = 'same-event';
      const r = ref();
      const results = await Promise.all([1, 2, 3, 4].map(() => send({ dedupeKey, ref: r })));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await prisma.notification.count()).toBe(1);
    });

    it('does not notify people about their own actions', async () => {
      expect(await send({ actorId: w.member.id, recipientId: w.member.id })).toBe(false);
      expect(await prisma.notification.count()).toBe(0);
    });

    it('does not notify someone outside the organization (and the database agrees)', async () => {
      expect(await send({ recipientId: w.outsider.id })).toBe(false);
      await expect(
        prisma.notification.create({
          data: {
            organizationId: w.org.id,
            recipientId: w.outsider.id,
            type: 'TASK_ASSIGNED',
            ref: ref(),
            dedupeKey: randomUUID(),
          },
        }),
      ).rejects.toThrow(/not a member/);
      expect(await prisma.notification.count()).toBe(0);
    });

    it('rejects a reference that carries anything but its approved ids', async () => {
      await expect(
        send({ ref: { ...ref(), title: 'Secret plan' } as unknown as NotificationRef }),
      ).rejects.toThrow();
      await expect(
        send({ type: 'CHAT_MENTION', ref: ref() as unknown as NotificationRef }),
      ).rejects.toThrow();
      expect(await prisma.notification.count()).toBe(0);
    });

    it('recovers from a failed transaction: nothing is left, and a retry makes exactly one', async () => {
      const dedupeKey = 'will-retry';
      const r = ref();
      await expect(
        prisma.$transaction(async (tx) => {
          await service.notify(tx, {
            organizationId: w.org.id,
            recipientId: w.member.id,
            type: 'TASK_ASSIGNED',
            ref: r,
            dedupeKey,
          });
          throw new Error('the rest of the work failed');
        }),
      ).rejects.toThrow('the rest of the work failed');
      expect(await prisma.notification.count()).toBe(0);
      expect(await send({ dedupeKey, ref: r })).toBe(true);
      expect(await send({ dedupeKey, ref: r })).toBe(false);
      expect(await prisma.notification.count()).toBe(1);
    });
  });

  describe('preferences', () => {
    it('defaults to on, and a person can turn a kind off and on again', async () => {
      let res = await w.member.b.get(`${base()}/preferences`);
      expect(res.status).toBe(200);
      expect(res.body.preferences).toEqual([
        { type: 'TASK_ASSIGNED', inApp: true },
        { type: 'WORKFLOW_RUN_FAILED', inApp: true },
        { type: 'CHAT_MENTION', inApp: true },
      ]);
      res = await w.member.b
        .put(`${base()}/preferences`)
        .send({ preferences: [{ type: 'TASK_ASSIGNED', inApp: false }] });
      expect(res.status).toBe(200);
      expect(res.body.preferences[0]).toEqual({ type: 'TASK_ASSIGNED', inApp: false });
      expect(await send()).toBe(false); // switched off: nothing is stored
      expect(await prisma.notification.count()).toBe(0);
      await w.member.b
        .put(`${base()}/preferences`)
        .send({ preferences: [{ type: 'TASK_ASSIGNED', inApp: true }] });
      expect(await send()).toBe(true);
    });

    it('only affects the person who set it, and only in their organization', async () => {
      await w.member.b
        .put(`${base()}/preferences`)
        .send({ preferences: [{ type: 'TASK_ASSIGNED', inApp: false }] });
      expect(await send({ recipientId: w.dev.id })).toBe(true);
      const other = await w.member.b.get(`${base(w.otherOrg.id)}/preferences`);
      expect([401, 403, 404]).toContain(other.status);
    });

    it('rejects unknown kinds, repeated kinds and extra fields', async () => {
      const put = (body: unknown) => w.member.b.put(`${base()}/preferences`).send(body as object);
      expect((await put({ preferences: [{ type: 'NOPE', inApp: false }] })).status).toBe(400);
      expect(
        (
          await put({
            preferences: [
              { type: 'TASK_ASSIGNED', inApp: false },
              { type: 'TASK_ASSIGNED', inApp: true },
            ],
          })
        ).status,
      ).toBe(400);
      expect(
        (await put({ preferences: [{ type: 'TASK_ASSIGNED', inApp: false, x: 1 }] })).status,
      ).toBe(400);
      expect((await put({ preferences: [] })).status).toBe(400);
    });
  });

  describe('reading (access is checked again every time)', () => {
    it('lists newest first with paging, and shows what the person may open', async () => {
      const refs = [ref(), ref(), ref()];
      for (const r of refs) {
        await send({ ref: r });
        open(w.member.id, r);
      }
      let res = await w.member.b.get(`${base()}?limit=2`);
      expect(res.status).toBe(200);
      expect(res.body.notifications.map((n: { ref: unknown }) => n.ref)).toEqual([
        refs[2],
        refs[1],
      ]);
      expect(res.body.notifications[0]).toMatchObject({
        available: true,
        type: 'TASK_ASSIGNED',
        actorId: w.admin.id,
        readAt: null,
      });
      res = await w.member.b.get(`${base()}?limit=2&before=${res.body.nextCursor}`);
      expect(res.body.notifications.map((n: { ref: unknown }) => n.ref)).toEqual([refs[0]]);
      expect(res.body.nextCursor).toBeNull();
    });

    it('fails closed: with no access rule the item is shown as unavailable, with no details', async () => {
      const r = ref();
      await send({ ref: r }); // nothing opened
      const res = await w.member.b.get(base());
      expect(res.body.notifications).toHaveLength(1);
      const item = res.body.notifications[0];
      expect(item).toEqual({
        id: expect.any(String),
        available: false,
        createdAt: expect.any(String),
        readAt: null,
      });
      expect(JSON.stringify(res.body)).not.toContain(r.taskId);
      expect(JSON.stringify(res.body)).not.toContain(w.admin.id);
    });

    it('hides an item once access is lost, and shows it again when access returns', async () => {
      const r = ref();
      await send({ ref: r });
      open(w.member.id, r);
      expect((await w.member.b.get(base())).body.notifications[0].available).toBe(true);
      allowed.clear(); // e.g. removed from a private channel
      const hidden = (await w.member.b.get(base())).body.notifications[0];
      expect(hidden.available).toBe(false);
      expect(hidden.ref).toBeUndefined();
      expect((await w.member.b.get(`${base()}/unread-count`)).body.count).toBe(0);
      open(w.member.id, r);
      expect((await w.member.b.get(`${base()}/unread-count`)).body.count).toBe(1);
    });

    it('treats an access rule that errors as "no access"', async () => {
      jest.restoreAllMocks();
      jest.spyOn(access, 'canOpen').mockRestore();
      await send();
      const res = await w.member.b.get(base()); // the real registry has no rule yet
      expect(res.body.notifications[0].available).toBe(false);
    });

    it('never shows another person’s notifications, or another organization’s', async () => {
      const r = ref();
      await send({ ref: r, recipientId: w.dev.id });
      open(w.dev.id, r);
      open(w.member.id, r);
      expect((await w.member.b.get(base())).body.notifications).toHaveLength(0);
      expect((await w.member.b.get(`${base()}/unread-count`)).body.count).toBe(0);
      expect((await w.dev.b.get(base())).body.notifications).toHaveLength(1);
      expect([403, 404]).toContain((await w.outsider.b.get(base())).status);
      expect((await w.member.b.get(base(w.otherOrg.id))).status).toBeGreaterThanOrEqual(403);
    });
  });

  describe('unread counts and marking read', () => {
    it('counts, marks one read, marks all read, and caps at 99', async () => {
      const refs = [ref(), ref(), ref()];
      for (const r of refs) {
        await send({ ref: r });
        open(w.member.id, r);
      }
      const count = async () => (await w.member.b.get(`${base()}/unread-count`)).body;
      expect(await count()).toEqual({ count: 3, capped: false });
      const first = (await w.member.b.get(base())).body.notifications[0];
      expect((await w.member.b.post(`${base()}/${first.id}/read`)).status).toBe(204);
      expect((await w.member.b.post(`${base()}/${first.id}/read`)).status).toBe(204); // again: fine
      expect(await count()).toEqual({ count: 2, capped: false });
      const unreadOnly = await w.member.b.get(`${base()}?unreadOnly=true`);
      expect(unreadOnly.body.notifications).toHaveLength(2);
      const all = await w.member.b.post(`${base()}/read-all`);
      expect(all.body).toEqual({ marked: 2 });
      expect(await count()).toEqual({ count: 0, capped: false });

      for (let i = 0; i < 101; i++) {
        const r = ref();
        await send({ ref: r });
        open(w.member.id, r);
      }
      expect(await count()).toEqual({ count: 99, capped: true });
    });

    it('cannot read-mark someone else’s notification (404), and read-all touches only your own', async () => {
      await send({ recipientId: w.dev.id });
      const theirs = await prisma.notification.findFirstOrThrow();
      expect((await w.member.b.post(`${base()}/${theirs.id}/read`)).status).toBe(404);
      expect((await w.member.b.post(`${base()}/${randomUUID()}/read`)).status).toBe(404);
      expect((await w.member.b.post(`${base()}/read-all`)).body).toEqual({ marked: 0 });
      expect((await prisma.notification.findFirstOrThrow()).readAt).toBeNull();
    });

    it('needs a login and a well-formed id', async () => {
      const { default: request } = await import('supertest');
      const anon = await request(app.getHttpServer()).get(base());
      expect(anon.status).toBe(401);
      expect((await w.member.b.post(`${base()}/not-a-uuid/read`)).status).toBe(400);
    });
  });
});
