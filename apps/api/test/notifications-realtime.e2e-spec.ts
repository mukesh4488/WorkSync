import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { REALTIME_PATH, RT_NOTIFICATION, type NotificationCreatedEvent } from '@worksync/shared';
import IORedis from 'ioredis';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import type { Env } from '../src/config/env';
import {
  NotificationsService,
  type CreatedNotification,
} from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { OrgChangeRelay } from '../src/realtime/org-change-relay';
import { RealtimeService } from '../src/realtime/realtime.service';
import { createTestApp, resetDatabase, setCookies, STRONG_PASSWORD } from './helpers';
import { TestUser } from './org-helpers';
import { API, buildWorld, World } from './project-helpers';

const WEB_ORIGIN = 'http://localhost:5173';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Live "a notification is waiting" hints (Phase 11, slice 2), over real Socket.IO connections. */
describe('Notification hints (e2e, real Socket.IO and Redis)', () => {
  let app: INestApplication;
  let url: string;
  let prisma: PrismaService;
  let service: NotificationsService;
  let relay: OrgChangeRelay;
  let realtime: RealtimeService;
  let channel: string;
  let w: World;
  const open: Socket[] = [];

  beforeAll(async () => {
    app = await createTestApp();
    await app.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
    prisma = app.get(PrismaService);
    service = app.get(NotificationsService);
    relay = app.get(OrgChangeRelay);
    realtime = app.get(RealtimeService);
    channel = `${app.get(ConfigService<Env, true>).get('QUEUE_PREFIX', { infer: true })}:realtime:notification`;
    await relay.startListening(); // as main.ts does: forwards the worker's notes to browsers
    await resetDatabase(app);
    w = await buildWorld(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    await prisma.notification.deleteMany();
  });
  afterEach(() => {
    for (const s of open.splice(0)) s.close();
  });

  async function connectAs(user: TestUser): Promise<Socket> {
    const res = await request(app.getHttpServer())
      .post(`${API}/auth/login`)
      .set('X-Requested-With', 'worksync')
      .send({ email: user.email, password: STRONG_PASSWORD });
    const cookie = setCookies(res)
      .map((c) => c.split(';')[0])
      .join('; ');
    const socket = io(url, {
      path: REALTIME_PATH,
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: { origin: WEB_ORIGIN, cookie },
    });
    open.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.on('connect', () => resolve());
      socket.on('connect_error', (e) => reject(e));
    });
    return socket;
  }
  const listen = (s: Socket) => {
    const got: NotificationCreatedEvent[] = [];
    s.on(RT_NOTIFICATION, (e: NotificationCreatedEvent) => got.push(e));
    return got;
  };
  const waitFor = async (cond: () => boolean, ms = 3000) => {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > ms) throw new Error('timed out waiting for the hint');
      await sleep(20);
    }
  };
  /** Saves one notification for the recipient in its own transaction (like a trigger would). */
  const save = (recipientId = w.member.id, dedupeKey: string = randomUUID()) =>
    prisma.$transaction((tx) =>
      service.notify(tx, {
        organizationId: w.org.id,
        recipientId,
        actorId: w.admin.id,
        type: 'TASK_ASSIGNED',
        ref: { taskId: randomUUID(), projectId: randomUUID() },
        dedupeKey,
      }),
    );

  it('sends the hint to the recipient only, with ids and nothing else', async () => {
    const recipient = await connectAs(w.member);
    const sameUserOtherTab = await connectAs(w.member);
    const others = [await connectAs(w.dev), await connectAs(w.admin), await connectAs(w.outsider)];
    const mine = listen(recipient);
    const myOtherTab = listen(sameUserOtherTab);
    const theirs = others.map(listen);

    const created = await save();
    await service.announce([created]);
    await waitFor(() => mine.length === 1 && myOtherTab.length === 1);
    await sleep(250); // the others had every chance to receive it

    const row = await prisma.notification.findFirstOrThrow();
    expect(mine[0]).toEqual({ organizationId: w.org.id, notificationId: row.id });
    expect(Object.keys(mine[0]!).sort()).toEqual(['notificationId', 'organizationId']);
    expect(theirs.flat()).toHaveLength(0);
  });

  it('sends nothing before the transaction commits, and nothing when it rolls back', async () => {
    const socket = await connectAs(w.member);
    const got = listen(socket);
    let created: CreatedNotification | null = null;
    await expect(
      prisma.$transaction(async (tx) => {
        created = await service.notify(tx, {
          organizationId: w.org.id,
          recipientId: w.member.id,
          type: 'TASK_ASSIGNED',
          ref: { taskId: randomUUID(), projectId: randomUUID() },
          dedupeKey: 'rolled-back',
        });
        throw new Error('the rest of the work failed');
      }),
    ).rejects.toThrow();
    await sleep(250);
    expect(created).not.toBeNull(); // notify itself sends nothing; only announce does, after commit
    expect(got).toHaveLength(0);
    expect(await prisma.notification.count()).toBe(0);
  });

  it('gives one hint, not several, when the same event is delivered again', async () => {
    const socket = await connectAs(w.member);
    const got = listen(socket);
    const results = await Promise.all([1, 2, 3].map(() => save(w.member.id, 'same-delivery')));
    await service.announce(results); // a careless caller announces every result
    await waitFor(() => got.length >= 1);
    await sleep(250);
    expect(got).toHaveLength(1);
    expect(await prisma.notification.count()).toBe(1);
    expect(got[0]!.notificationId).toBe((await prisma.notification.findFirstOrThrow()).id);
  });

  it('keeps the saved notification when the live channel fails', async () => {
    const created = await save();
    jest.spyOn(realtime, 'publishNotification').mockImplementation(() => {
      throw new Error('socket server broke');
    });
    await expect(service.announce([created])).resolves.toBeUndefined();
    expect(await prisma.notification.count()).toBe(1);

    // and the background (worker) path with an unreachable Redis
    jest.spyOn(realtime, 'isLive', 'get').mockReturnValue(false);
    const target = relay as unknown as { url: string; publisher: IORedis | null };
    const original = target.url;
    target.url = 'redis://127.0.0.1:1';
    try {
      await expect(service.announce([created])).resolves.toBeUndefined();
    } finally {
      target.url = original;
      target.publisher?.disconnect();
      target.publisher = null;
    }
    expect(await prisma.notification.count()).toBe(1);
    const list = await w.member.b.get(`${API}/organizations/${w.org.id}/notifications`);
    expect(list.body.notifications).toHaveLength(1); // REST is still the source of truth
  });

  it('delivers a hint sent from the worker process through Redis, to the recipient only', async () => {
    const recipient = await connectAs(w.member);
    const other = await connectAs(w.dev);
    const mine = listen(recipient);
    const theirs = listen(other);
    jest.spyOn(realtime, 'isLive', 'get').mockReturnValue(false); // as in the worker process

    const created = await save();
    await service.announce([created]);
    await waitFor(() => mine.length === 1);
    await sleep(250);
    expect(mine[0]).toEqual({ organizationId: w.org.id, notificationId: created!.id });
    expect(theirs).toHaveLength(0);
  });

  it('ignores a malformed or over-stuffed note on the Redis channel', async () => {
    const socket = await connectAs(w.member);
    const got = listen(socket);
    const pub = new IORedis(process.env['REDIS_URL']!);
    try {
      const ok = {
        recipientId: w.member.id,
        organizationId: w.org.id,
        notificationId: randomUUID(),
      };
      await pub.publish(channel, 'not json');
      await pub.publish(channel, JSON.stringify({ ...ok, title: 'Secret plan' })); // extra text
      await pub.publish(channel, JSON.stringify({ ...ok, notificationId: 'nope' }));
      await pub.publish(channel, JSON.stringify({ organizationId: w.org.id }));
      await sleep(300);
      expect(got).toHaveLength(0);
      await pub.publish(channel, JSON.stringify(ok)); // a well-formed one still goes through
      await waitFor(() => got.length === 1);
      expect(got[0]).toEqual({
        organizationId: ok.organizationId,
        notificationId: ok.notificationId,
      });
      expect(JSON.stringify(got[0])).not.toContain(w.member.id); // the recipient id is not sent on
    } finally {
      pub.disconnect();
    }
  });
});
