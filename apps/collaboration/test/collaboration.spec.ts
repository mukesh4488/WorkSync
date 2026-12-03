import type { PrismaClient } from '@worksync/database';
import { DOCUMENT_MAX_VERSIONS } from '@worksync/shared';
import jwt from 'jsonwebtoken';
import * as Y from 'yjs';
import type { CollaborationServer } from '../src/server';
import { pruneVersions } from '../src/versions';
import {
  connectClient,
  cookieFor,
  makePrisma,
  readText,
  resetDatabase,
  SECRET,
  seedWorld,
  sleep,
  startServer,
  tokenFor,
  typeText,
  waitFor,
  type Client,
  type World,
} from './helpers';

describe('Collaboration server', () => {
  let prisma: PrismaClient;
  let collab: CollaborationServer;
  let url: string;
  let w: World;
  const clients: Client[] = [];

  beforeAll(async () => {
    prisma = makePrisma();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await resetDatabase(prisma);
    w = await seedWorld(prisma);
    ({ collab, url } = await startServer(prisma));
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.destroy();
    await collab.stop();
  });

  const open = (
    userId: string | null,
    docId = w.doc.id,
    headers: { cookie?: string; origin?: string } = {},
  ) => {
    const client = connectClient(url, docId, {
      cookie: userId ? cookieFor(userId) : undefined,
      ...headers,
    });
    clients.push(client);
    return client;
  };
  const closedWith = (c: Client, reason: string) =>
    c.events.closes.some((e) => e.reason === reason);
  const storedState = async () =>
    (
      await prisma.document.findUniqueOrThrow({
        where: { id: w.doc.id },
        select: { yjsState: true },
      })
    ).yjsState;

  describe('who may open a document', () => {
    it('lets a member in and syncs', async () => {
      const c = open(w.editor.id);
      await c.ready;
      expect(c.events.scope).toEqual(['read-write']);
    });

    it('refuses a connection without a login cookie', async () => {
      await expect(open(null).ready).rejects.toThrow(/auth failed/);
    });

    it('refuses forged, expired, wrongly signed and unsigned tokens', async () => {
      const refused = async (cookie: string) => {
        await expect(open(null, w.doc.id, { cookie }).ready).rejects.toThrow(/auth failed/);
      };
      await refused('ws_access=garbage');
      await refused(`ws_access=${tokenFor(w.editor.id, { expiresIn: -10 })}`);
      await refused(
        `ws_access=${jwt.sign({}, 'another-secret-that-is-long-enough-123', { subject: w.editor.id })}`,
      );
      await refused(`ws_access=${jwt.sign({}, '', { algorithm: 'none', subject: w.editor.id })}`);
      await refused(`ws_access=${jwt.sign({}, SECRET, { algorithm: 'HS256' })}`); // no subject
    });

    it('refuses people from other organizations, with the same answer as for a missing document', async () => {
      const outsider = open(w.outsider.id);
      const missing = open(w.editor.id, '00000000-0000-4000-8000-000000000000');
      await expect(outsider.ready).rejects.toThrow(/auth failed/);
      await expect(missing.ready).rejects.toThrow(/auth failed/);
      expect(outsider.events.authFailed).toEqual(missing.events.authFailed);
    });

    it('refuses names that are not document ids', async () => {
      await expect(open(w.editor.id, '../../etc/passwd').ready).rejects.toThrow(/auth failed/);
    });

    it('refuses a deleted document and a deactivated account', async () => {
      await prisma.user.update({ where: { id: w.owner.id }, data: { isActive: false } });
      await expect(open(w.owner.id).ready).rejects.toThrow(/auth failed/);
      await prisma.document.update({ where: { id: w.doc.id }, data: { deletedAt: new Date() } });
      await expect(open(w.editor.id).ready).rejects.toThrow(/auth failed/);
    });

    it('refuses a connection that comes from another website', async () => {
      const c = open(w.editor.id, w.doc.id, { origin: 'https://evil.example' });
      await sleep(600);
      expect(c.provider.isSynced).toBe(false);
      expect(c.events.scope).toEqual([]);
      expect(collab.server.hocuspocus.getConnectionsCount()).toBe(0);
    });
  });

  describe('editing together', () => {
    it("shows one person's typing to the other, and saves it", async () => {
      const a = open(w.editor.id);
      const b = open(w.owner.id);
      await Promise.all([a.ready, b.ready]);
      typeText(a.ydoc, 'Hello team');
      await waitFor(() => readText(b.ydoc).includes('Hello team'));
      await waitFor(async () => (await storedState()) !== null);
    });

    it('merges simultaneous edits from both people without losing either', async () => {
      const a = open(w.editor.id);
      const b = open(w.owner.id);
      await Promise.all([a.ready, b.ready]);
      typeText(a.ydoc, 'from Ed');
      typeText(b.ydoc, 'from Olivia');
      await waitFor(
        () => readText(a.ydoc).includes('from Olivia') && readText(b.ydoc).includes('from Ed'),
      );
      expect(readText(a.ydoc)).toBe(readText(b.ydoc));
    });

    it('loads the saved content for the next person, even after the server restarts', async () => {
      const a = open(w.editor.id);
      await a.ready;
      typeText(a.ydoc, 'Saved text');
      await waitFor(async () => (await storedState()) !== null);
      a.destroy();
      await collab.stop();
      ({ collab, url } = await startServer(prisma));
      const b = open(w.owner.id);
      await b.ready;
      expect(readText(b.ydoc)).toContain('Saved text');
    });

    it('lets a Viewer read but silently ignores their changes', async () => {
      const editor = open(w.editor.id);
      await editor.ready;
      typeText(editor.ydoc, 'Original');
      const viewer = open(w.viewer.id);
      await viewer.ready;
      expect(viewer.events.scope).toEqual(['readonly']);
      await waitFor(() => readText(viewer.ydoc).includes('Original')); // they can read
      typeText(viewer.ydoc, 'Vandalism');
      await sleep(500);
      expect(readText(editor.ydoc)).not.toContain('Vandalism');
      await waitFor(async () => (await storedState()) !== null);
      const fresh = open(w.owner.id);
      await fresh.ready;
      expect(readText(fresh.ydoc)).not.toContain('Vandalism');
    });

    it('makes documents of an archived project read-only for everyone', async () => {
      const project = await prisma.project.create({
        data: {
          organizationId: w.org.id,
          workspaceId: w.workspace.id,
          name: 'Old',
          key: 'OLD',
          createdById: w.owner.id,
          archivedAt: new Date(),
        },
      });
      await prisma.document.update({ where: { id: w.doc.id }, data: { projectId: project.id } });
      const c = open(w.owner.id);
      await c.ready;
      expect(c.events.scope).toEqual(['readonly']);
    });

    it('shows cursor names from the database, not what the browser claims', async () => {
      const a = open(w.editor.id);
      const b = open(w.owner.id);
      await Promise.all([a.ready, b.ready]);
      a.provider.setAwarenessField('user', { name: 'Totally The Admin', color: '#ff0000' });
      await waitFor(() => {
        const states = b.provider.awareness?.getStates();
        return [...(states?.values() ?? [])].some((s) => s.user?.color === '#ff0000');
      });
      const seen = [...(b.provider.awareness?.getStates().values() ?? [])]
        .map((s) => s.user)
        .filter((u) => u?.color === '#ff0000');
      expect(seen.map((u) => u.name)).toEqual([w.editor.name]);
    });
  });

  describe('versions', () => {
    it('saves a named version for an editor', async () => {
      const a = open(w.editor.id);
      await a.ready;
      typeText(a.ydoc, 'Draft one');
      await sleep(150);
      a.provider.sendStateless(JSON.stringify({ type: 'save_version', label: 'Milestone' }));
      await waitFor(() => a.events.stateless.length > 0);
      expect(a.events.stateless[0]).toMatchObject({ type: 'version_saved' });
      const version = await prisma.documentVersion.findFirstOrThrow({
        where: { label: 'Milestone' },
      });
      expect(version.createdById).toBe(w.editor.id);
      const snapshot = new Y.Doc();
      Y.applyUpdate(snapshot, version.yjsSnapshot);
      expect(readText(snapshot)).toContain('Draft one');
    });

    it('refuses to save a version for a Viewer, and rejects malformed or too-frequent requests', async () => {
      const viewer = open(w.viewer.id);
      await viewer.ready;
      viewer.provider.sendStateless(JSON.stringify({ type: 'save_version', label: 'x' }));
      await waitFor(() => viewer.events.stateless.length > 0);
      expect(viewer.events.stateless[0]).toMatchObject({ type: 'error' });

      const a = open(w.editor.id);
      await a.ready;
      a.provider.sendStateless('not json');
      a.provider.sendStateless(JSON.stringify({ type: 'delete_everything' }));
      a.provider.sendStateless(JSON.stringify({ type: 'save_version', label: 'x'.repeat(500) }));
      await waitFor(() => a.events.stateless.length >= 3);
      expect(a.events.stateless.every((m) => (m as { type: string }).type === 'error')).toBe(true);

      a.provider.sendStateless(JSON.stringify({ type: 'save_version', label: 'one' }));
      a.provider.sendStateless(JSON.stringify({ type: 'save_version', label: 'two' }));
      await waitFor(() => a.events.stateless.length >= 5);
      const kinds = a.events.stateless.slice(3).map((m) => (m as { type: string }).type);
      expect(kinds.sort()).toEqual(['error', 'version_saved']); // the second one came too soon
      expect(await prisma.documentVersion.count()).toBe(1);
    });

    it('saves an automatic version while people edit, but not more often than every 10 minutes', async () => {
      const a = open(w.editor.id);
      await a.ready;
      typeText(a.ydoc, 'first');
      await waitFor(async () => (await prisma.documentVersion.count()) === 1);
      typeText(a.ydoc, 'second');
      await sleep(600);
      expect(await prisma.documentVersion.count()).toBe(1);
      const auto = await prisma.documentVersion.findFirstOrThrow();
      expect(auto.label).toBeNull();
      expect(auto.createdById).toBeNull();
    });

    it('does not save a version for an empty document', async () => {
      const a = open(w.editor.id);
      await a.ready;
      a.ydoc.getMap('settings').set('x', 1); // a change, but no editor content
      await waitFor(async () => (await storedState()) !== null);
      expect(await prisma.documentVersion.count()).toBe(0);
    });

    it('keeps at most the allowed number of versions, dropping automatic ones first', async () => {
      const data = (label: string | null, i: number) => ({
        documentId: w.doc.id,
        yjsSnapshot: Buffer.from([i]),
        label,
        createdAt: new Date(Date.now() - (1000 - i) * 1000),
      });
      await prisma.documentVersion.createMany({
        data: [
          data('Keep me', 0),
          data('Keep me too', 1),
          ...Array.from({ length: DOCUMENT_MAX_VERSIONS + 5 }, (_, i) => data(null, i + 2)),
        ],
      });
      await pruneVersions(prisma, w.doc.id);
      expect(await prisma.documentVersion.count()).toBe(DOCUMENT_MAX_VERSIONS);
      const manual = await prisma.documentVersion.count({ where: { label: { not: null } } });
      expect(manual).toBe(2);
    });
  });

  describe('losing access', () => {
    it('disconnects a member who was removed', async () => {
      const a = open(w.editor.id);
      await a.ready;
      await prisma.organizationMember.deleteMany({ where: { userId: w.editor.id } });
      expect(await collab.revalidateConnections()).toBe(1);
      await waitFor(() => closedWith(a, 'Forbidden'));
    });

    it('disconnects everyone when the document is deleted, and a deactivated person', async () => {
      const a = open(w.editor.id);
      const b = open(w.owner.id);
      await Promise.all([a.ready, b.ready]);
      await prisma.user.update({ where: { id: w.owner.id }, data: { isActive: false } });
      expect(await collab.revalidateConnections()).toBe(1);
      await waitFor(() => closedWith(b, 'Forbidden'));
      await prisma.document.update({ where: { id: w.doc.id }, data: { deletedAt: new Date() } });
      expect(await collab.revalidateConnections()).toBe(1);
      await waitFor(() => closedWith(a, 'Forbidden'));
    });

    it('closes the connection of people whose rights changed, so they reconnect with the new rights', async () => {
      const project = await prisma.project.create({
        data: {
          organizationId: w.org.id,
          workspaceId: w.workspace.id,
          name: 'P',
          key: 'P',
          createdById: w.owner.id,
        },
      });
      await prisma.document.update({ where: { id: w.doc.id }, data: { projectId: project.id } });
      const a = open(w.editor.id);
      await a.ready;
      expect(a.events.scope).toEqual(['read-write']);
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } });
      expect(await collab.revalidateConnections()).toBe(1);
      await waitFor(() => closedWith(a, 'Forbidden'));
      a.reconnect(); // the editor does this when it is told its rights changed
      await waitFor(() => a.events.scope.includes('readonly'));
    });

    it('leaves people with unchanged access alone', async () => {
      const a = open(w.editor.id);
      await a.ready;
      expect(await collab.revalidateConnections()).toBe(0);
    });
  });

  describe('limits', () => {
    it('refuses to save a document that grows too large, keeps the last good copy and disconnects', async () => {
      const a = open(w.editor.id);
      await a.ready;
      typeText(a.ydoc, 'small and fine');
      await waitFor(async () => (await storedState()) !== null);
      const before = (await storedState())!.length;
      const text = a.ydoc.getText('big');
      for (let i = 0; i < 6; i++) text.insert(text.length, 'x'.repeat(1_000_000));
      await waitFor(() => closedWith(a, 'Document too large'), 15000);
      expect((await storedState())!.length).toBe(before);
    });
  });
});
