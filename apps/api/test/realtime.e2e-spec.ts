import type { INestApplication } from '@nestjs/common';
import {
  REALTIME_PATH,
  RT_EVICTED,
  RT_FOCUS_TASK,
  RT_JOIN_ORG,
  RT_JOIN_PROJECT,
  RT_LEAVE_PROJECT,
  RT_ORG_CHANGED,
  RT_PRESENCE,
  type OrgChangedEvent,
  type PresenceEvent,
  type RealtimeAck,
} from '@worksync/shared';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { TestStorage, useTestStorage } from './fake-s3';
import { createTestApp, resetDatabase, setCookies, STRONG_PASSWORD } from './helpers';
import { TestUser } from './org-helpers';
import { API, buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

const WEB_ORIGIN = 'http://localhost:5173';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Real-time (e2e, real Socket.IO connections)', () => {
  let app: INestApplication;
  let url: string;
  let w: World;
  let project: { id: string };
  const open: Socket[] = [];
  let objectStore: TestStorage;

  beforeAll(async () => {
    objectStore = await useTestStorage();
    app = await createTestApp();
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    url = `http://127.0.0.1:${address.port}`;
    await resetDatabase(app);
    w = await buildWorld(app);
  });
  afterAll(async () => {
    await app.close();
    await objectStore.stop();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Platform Team');
  });
  afterEach(() => {
    for (const s of open.splice(0)) s.close();
  });

  /** The login cookie of a user, as a browser would send it. */
  async function cookieOf(user: TestUser, password = STRONG_PASSWORD): Promise<string> {
    const res = await request(app.getHttpServer())
      .post(`${API}/auth/login`)
      .set('X-Requested-With', 'worksync')
      .send({ email: user.email, password });
    expect(res.status).toBe(200);
    return setCookies(res)
      .map((c) => c.split(';')[0])
      .join('; ');
  }

  /** Opens a connection and waits for the result (connected, or the refusal message). */
  async function connect(
    cookie: string | null,
    headers: Record<string, string> = { origin: WEB_ORIGIN },
  ): Promise<{ socket: Socket; error?: string }> {
    const socket = io(url, {
      path: REALTIME_PATH,
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: { ...headers, ...(cookie ? { cookie } : {}) },
    });
    open.push(socket);
    return new Promise((resolve) => {
      socket.on('connect', () => resolve({ socket }));
      socket.on('connect_error', (e) => resolve({ socket, error: e.message }));
    });
  }

  async function connectAs(user: TestUser) {
    const { socket, error } = await connect(await cookieOf(user));
    expect(error).toBeUndefined();
    return socket;
  }

  const join = (s: Socket, orgId = w.org.id) =>
    s.emitWithAck(RT_JOIN_ORG, { organizationId: orgId }) as Promise<RealtimeAck>;
  const watch = (s: Socket, projectId = project.id, orgId = w.org.id) =>
    s.emitWithAck(RT_JOIN_PROJECT, { organizationId: orgId, projectId }) as Promise<RealtimeAck>;

  /** Collects every event of one kind that arrives. */
  function collect<T>(s: Socket, event: string): T[] {
    const received: T[] = [];
    s.on(event, (payload: T) => received.push(payload));
    return received;
  }
  async function waitFor(condition: () => boolean, ms = 3000): Promise<void> {
    const start = Date.now();
    while (!condition()) {
      if (Date.now() - start > ms) throw new Error('timed out waiting for the real-time event');
      await sleep(20);
    }
  }

  describe('who may connect', () => {
    it('refuses a connection without a login cookie', async () => {
      expect((await connect(null)).error).toBe('unauthorized');
    });

    it('refuses a forged or garbage login cookie', async () => {
      expect((await connect('ws_access=not-a-real-token')).error).toBe('unauthorized');
      expect((await connect('ws_access=')).error).toBe('unauthorized');
    });

    it('refuses a connection from another website (cross-site hijacking)', async () => {
      const cookie = await cookieOf(w.dev);
      const { error } = await connect(cookie, { origin: 'https://evil.example' });
      expect(error).toBeDefined();
    });

    it('accepts a valid session from our own website', async () => {
      const { socket, error } = await connect(await cookieOf(w.dev));
      expect(error).toBeUndefined();
      expect(socket.connected).toBe(true);
    });

    it('refuses a deactivated account', async () => {
      const cookie = await cookieOf(w.member);
      await app
        .get(PrismaService)
        .user.update({ where: { id: w.member.id }, data: { isActive: false } });
      try {
        expect((await connect(cookie)).error).toBe('unauthorized');
      } finally {
        await app
          .get(PrismaService)
          .user.update({ where: { id: w.member.id }, data: { isActive: true } });
      }
    });
  });

  describe('joining rooms (membership is checked in the database)', () => {
    it('lets a member join their organization', async () => {
      expect(await join(await connectAs(w.dev))).toEqual({ ok: true });
    });

    it('answers "not found" to a non-member, exactly like a missing organization', async () => {
      const outsider = await connectAs(w.outsider);
      const refused = await join(outsider);
      const missing = await join(outsider, '00000000-0000-4000-8000-000000000000');
      expect(refused).toEqual({ ok: false, error: 'not_found' });
      expect(missing).toEqual(refused);
    });

    it('rejects malformed messages', async () => {
      const s = await connectAs(w.dev);
      expect(await s.emitWithAck(RT_JOIN_ORG, { organizationId: 'nope' })).toEqual({
        ok: false,
        error: 'bad_request',
      });
      expect(await s.emitWithAck(RT_JOIN_ORG, 'hello')).toEqual({
        ok: false,
        error: 'bad_request',
      });
      expect(await s.emitWithAck(RT_JOIN_ORG, { organizationId: w.org.id, extra: 1 })).toEqual({
        ok: true,
      }); // unknown extra fields are simply ignored
    });

    it("refuses a project that belongs to someone else's organization", async () => {
      const other = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Secret');
      const s = await connectAs(w.dev);
      // right organization, wrong project
      expect(await watch(s, other.id)).toEqual({ ok: false, error: 'not_found' });
      // someone else's organization and project
      expect(await watch(s, other.id, w.otherOrg.id)).toEqual({ ok: false, error: 'not_found' });
    });

    it('drops a connection that floods the server with messages', async () => {
      const s = await connectAs(w.dev);
      const disconnected = new Promise<void>((resolve) => s.on('disconnect', () => resolve()));
      for (let i = 0; i < 80; i++) s.emit(RT_JOIN_ORG, { organizationId: w.org.id });
      await disconnected;
      expect(s.connected).toBe(false);
    });
  });

  describe('live change announcements', () => {
    it('tells every watching member when someone changes something', async () => {
      const watcher = await connectAs(w.dev);
      await join(watcher);
      const events = collect<OrgChangedEvent>(watcher, RT_ORG_CHANGED);

      const task = await mkTask(w.member, w.org.id, project.id, { title: 'Secret roadmap' });
      await waitFor(() => events.length >= 1);

      expect(events[0]).toEqual({
        organizationId: w.org.id,
        projectId: project.id,
        taskId: null, // creating: the id is not in the URL yet
        actorId: w.member.id,
      });

      const before = events.length;
      await w.member.b.patch(`${API}/organizations/${w.org.id}/tasks/${task.id}`).send({
        title: 'Renamed',
      });
      await waitFor(() => events.length > before);
      expect(events.at(-1)).toMatchObject({ taskId: task.id, actorId: w.member.id });
    });

    it('carries ids only, never titles or other business data', async () => {
      const watcher = await connectAs(w.dev);
      await join(watcher);
      const events = collect<OrgChangedEvent>(watcher, RT_ORG_CHANGED);
      await mkTask(w.member, w.org.id, project.id, { title: 'Top secret title' });
      await waitFor(() => events.length >= 1);
      expect(Object.keys(events[0]!).sort()).toEqual([
        'actorId',
        'organizationId',
        'projectId',
        'taskId',
      ]);
      expect(JSON.stringify(events)).not.toContain('Top secret');
    });

    it('announces comments, uploads and deletes as well', async () => {
      const task = await mkTask(w.member, w.org.id, project.id);
      const watcher = await connectAs(w.dev);
      await join(watcher);
      const events = collect<OrgChangedEvent>(watcher, RT_ORG_CHANGED);

      await w.member.b
        .post(`${API}/organizations/${w.org.id}/tasks/${task.id}/comments`)
        .send({ body: 'hello' });
      await w.member.b
        .post(`${API}/organizations/${w.org.id}/tasks/${task.id}/attachments`)
        .attach('file', Buffer.from('plain text'), 'note.txt');
      await w.member.b.delete(`${API}/organizations/${w.org.id}/tasks/${task.id}`);
      await waitFor(() => events.length >= 3);
      expect(events.every((e) => e.taskId === task.id)).toBe(true);
    });

    it('does not announce anything for reads', async () => {
      const watcher = await connectAs(w.dev);
      await join(watcher);
      const events = collect<OrgChangedEvent>(watcher, RT_ORG_CHANGED);
      await w.member.b.get(`${API}/organizations/${w.org.id}/projects`);
      await w.member.b.get(`${API}/organizations/${w.org.id}/tasks`);
      await sleep(300);
      expect(events).toEqual([]);
    });

    it('does not announce a refused or failed change', async () => {
      const watcher = await connectAs(w.dev);
      await join(watcher);
      const events = collect<OrgChangedEvent>(watcher, RT_ORG_CHANGED);

      // A Viewer may not create tasks (403), an outsider is not a member (404), bad input is 400.
      const forbidden = await w.viewer.b
        .post(`${API}/organizations/${w.org.id}/projects/${project.id}/tasks`)
        .send({ title: 'x' });
      const hidden = await w.outsider.b
        .post(`${API}/organizations/${w.org.id}/projects/${project.id}/tasks`)
        .send({ title: 'x' });
      const invalid = await w.member.b
        .post(`${API}/organizations/${w.org.id}/projects/${project.id}/tasks`)
        .send({ title: '' });
      expect([forbidden.status, hidden.status, invalid.status]).toEqual([403, 404, 400]);
      await sleep(300);
      expect(events).toEqual([]);
    });

    it("never reaches people outside the organization, nor someone who didn't join", async () => {
      const outsider = await connectAs(w.outsider);
      await join(outsider, w.otherOrg.id); // legitimately watching THEIR organization
      const notJoined = await connectAs(w.admin); // member of the org, but never joined the room
      const outsiderEvents = collect<OrgChangedEvent>(outsider, RT_ORG_CHANGED);
      const idleEvents = collect<OrgChangedEvent>(notJoined, RT_ORG_CHANGED);

      const watcher = await connectAs(w.dev);
      await join(watcher);
      const events = collect<OrgChangedEvent>(watcher, RT_ORG_CHANGED);

      await mkTask(w.member, w.org.id, project.id);
      await waitFor(() => events.length >= 1);
      await sleep(300);
      expect(outsiderEvents).toEqual([]);
      expect(idleEvents).toEqual([]);
    });
  });

  describe('presence (who is looking at a project)', () => {
    it('shows each person once, even with several tabs, and updates as people come and go', async () => {
      const a = await connectAs(w.dev);
      const aSecondTab = await connectAs(w.dev);
      const b = await connectAs(w.member);
      const seenByA = collect<PresenceEvent>(a, RT_PRESENCE);

      expect(await watch(a)).toEqual({ ok: true });
      await watch(aSecondTab);
      expect(await watch(b)).toEqual({ ok: true });
      await waitFor(() => seenByA.at(-1)?.users.length === 2);
      expect(
        seenByA
          .at(-1)!
          .users.map((u) => u.id)
          .sort(),
      ).toEqual([w.dev.id, w.member.id].sort());
      expect(seenByA.at(-1)!.projectId).toBe(project.id);

      // One of dev's two tabs closes: dev is still here.
      aSecondTab.close();
      await sleep(200);
      expect(seenByA.at(-1)!.users.map((u) => u.id)).toContain(w.dev.id);

      // The other person leaves.
      expect(await b.emitWithAck(RT_LEAVE_PROJECT)).toEqual({ ok: true });
      await waitFor(() => seenByA.at(-1)!.users.length === 1);
      expect(seenByA.at(-1)!.users[0]!.id).toBe(w.dev.id);
    });

    it('removes a person when their connection drops', async () => {
      const a = await connectAs(w.dev);
      const b = await connectAs(w.member);
      await watch(a);
      await watch(b);
      const seenByA = collect<PresenceEvent>(a, RT_PRESENCE);
      b.close();
      await waitFor(() => seenByA.at(-1)?.users.length === 1);
    });

    it('moves a person between projects and shows which task they have open', async () => {
      const second = await mkProject(w.pm, w.org.id, w.workspace.id, 'Mobile App');
      const task = await mkTask(w.member, w.org.id, project.id);
      const a = await connectAs(w.dev);
      const b = await connectAs(w.member);
      await watch(a);
      await watch(b);
      const seenByA = collect<PresenceEvent>(a, RT_PRESENCE);

      expect(await b.emitWithAck(RT_FOCUS_TASK, { taskId: task.id })).toEqual({ ok: true });
      await waitFor(
        () => seenByA.at(-1)?.users.find((u) => u.id === w.member.id)?.taskId === task.id,
      );

      // A task of another project cannot be "focused".
      const foreign = await mkTask(w.pm, w.org.id, second.id);
      expect(await b.emitWithAck(RT_FOCUS_TASK, { taskId: foreign.id })).toEqual({
        ok: false,
        error: 'not_found',
      });

      // Switching project removes them from the first one.
      await watch(b, second.id);
      await waitFor(() => seenByA.at(-1)?.users.length === 1);
    });

    it('needs a project to be joined before a task can be focused', async () => {
      const s = await connectAs(w.dev);
      const task = await mkTask(w.member, w.org.id, project.id);
      expect(await s.emitWithAck(RT_FOCUS_TASK, { taskId: task.id })).toEqual({
        ok: false,
        error: 'not_found',
      });
    });
  });

  describe('losing access', () => {
    it('stops live updates at once when a member is removed', async () => {
      const removed = await connectAs(w.member);
      await watch(removed);
      const events = collect<OrgChangedEvent>(removed, RT_ORG_CHANGED);
      const evicted = collect<{ organizationId: string }>(removed, RT_EVICTED);
      const watcher = await connectAs(w.dev);
      await watch(watcher);
      const presence = collect<PresenceEvent>(watcher, RT_PRESENCE);

      const res = await w.owner.b.delete(`${API}/organizations/${w.org.id}/members/${w.member.id}`);
      expect(res.status).toBe(204);
      await waitFor(() => evicted.length === 1);
      expect(evicted[0]).toEqual({ organizationId: w.org.id });
      await waitFor(() => presence.at(-1)?.users.every((u) => u.id !== w.member.id) === true);

      await mkTask(w.pm, w.org.id, project.id);
      await sleep(300);
      expect(events).toEqual([]);
      // ...and they cannot simply join again
      expect(await join(removed)).toEqual({ ok: false, error: 'not_found' });
    });

    it('closes every connection when the user changes their password', async () => {
      const s = await connectAs(w.admin);
      const gone = new Promise<void>((resolve) => s.on('disconnect', () => resolve()));
      const res = await w.admin.b
        .post(`${API}/users/me/password`)
        .send({ currentPassword: STRONG_PASSWORD, newPassword: 'An0therStrongPassw0rd!' });
      expect(res.status).toBe(200);
      await gone;
      expect(s.connected).toBe(false);
      // restore, so later tests can still sign in
      const again = await request(app.getHttpServer())
        .post(`${API}/auth/login`)
        .set('X-Requested-With', 'worksync')
        .send({ email: w.admin.email, password: 'An0therStrongPassw0rd!' });
      const cookie = setCookies(again)
        .map((c) => c.split(';')[0])
        .join('; ');
      await request(app.getHttpServer())
        .post(`${API}/users/me/password`)
        .set('X-Requested-With', 'worksync')
        .set('Cookie', cookie)
        .send({ currentPassword: 'An0therStrongPassw0rd!', newPassword: STRONG_PASSWORD });
    });
  });
});
