import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, resetProjectData, World } from './project-helpers';
import { TestUser } from './org-helpers';

describe('Documents (e2e)', () => {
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
    await resetProjectData(app);
    await prisma.document.deleteMany();
  });

  const docs = (orgId = w.org.id) => `${API}/organizations/${orgId}/documents`;
  const create = (user: TestUser, body: Record<string, unknown> = {}, orgId = w.org.id) =>
    user.b.post(docs(orgId)).send({ workspaceId: w.workspace.id, title: 'Design notes', ...body });
  const mk = async (user = w.member, body: Record<string, unknown> = {}) => {
    const res = await create(user, body);
    expect(res.status).toBe(201);
    return res.body.document as { id: string; title: string; readOnly: boolean };
  };

  describe('creating', () => {
    it('lets contributors create a document and records the author', async () => {
      const res = await create(w.dev, { title: '  Release plan  ' });
      expect(res.status).toBe(201);
      expect(res.body.document).toMatchObject({
        title: 'Release plan',
        workspaceId: w.workspace.id,
        project: null,
        readOnly: false,
        createdBy: { id: w.dev.id },
      });
    });

    it('refuses Viewers (403) and outsiders (404)', async () => {
      expect((await create(w.viewer)).status).toBe(403);
      expect((await create(w.outsider)).status).toBe(404);
      expect(await prisma.document.count()).toBe(0);
    });

    it('validates the title', async () => {
      expect((await create(w.member, { title: '   ' })).status).toBe(400);
      expect((await create(w.member, { title: 'x'.repeat(201) })).status).toBe(400);
      expect((await create(w.member, { title: undefined })).status).toBe(400);
    });

    it("refuses another organization's workspace or project", async () => {
      expect((await create(w.member, { workspaceId: w.otherWorkspace.id })).status).toBe(400);
      const foreign = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Secret');
      expect((await create(w.member, { projectId: foreign.id })).status).toBe(400);
      expect((await create(w.member, { workspaceId: 'nope' })).status).toBe(400);
    });

    it('links a document to a project of the same workspace', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Platform Team');
      const doc = await create(w.member, { projectId: project.id });
      expect(doc.body.document.project).toMatchObject({ id: project.id, key: project.key });
    });

    it('refuses to create documents in an archived project', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Old');
      await w.pm.b.post(`${API}/organizations/${w.org.id}/projects/${project.id}/archive`);
      const res = await create(w.member, { projectId: project.id });
      expect(res.status).toBe(409);
    });
  });

  describe('reading', () => {
    it('lets every member (even Viewers) list and open documents', async () => {
      const doc = await mk();
      for (const user of [w.viewer, w.dev, w.owner]) {
        const list = await user.b.get(docs());
        expect(list.status).toBe(200);
        expect(list.body.items.map((d: { id: string }) => d.id)).toEqual([doc.id]);
        expect((await user.b.get(`${docs()}/${doc.id}`)).status).toBe(200);
      }
    });

    it('shows nothing to outsiders: 404 everywhere, also through their own organization URL', async () => {
      const doc = await mk();
      const mine = await create(w.outsider, { workspaceId: w.otherWorkspace.id }, w.otherOrg.id);
      expect(mine.status).toBe(201);
      const probes = [
        w.outsider.b.get(docs()),
        w.outsider.b.get(`${docs()}/${doc.id}`),
        w.outsider.b.patch(`${docs()}/${doc.id}`).send({ title: 'hacked' }),
        w.outsider.b.delete(`${docs()}/${doc.id}`),
        w.outsider.b.get(`${docs()}/${doc.id}/versions`),
        // the other tenant's own URL must not reveal this tenant's document either
        w.outsider.b.get(`${docs(w.otherOrg.id)}/${doc.id}`),
        w.outsider.b.patch(`${docs(w.otherOrg.id)}/${doc.id}`).send({ title: 'hacked' }),
        w.outsider.b.delete(`${docs(w.otherOrg.id)}/${doc.id}`),
        w.outsider.b.get(`${docs(w.otherOrg.id)}/${doc.id}/versions`),
      ];
      const statuses = (await Promise.all(probes)).map((r) => r.status);
      expect(statuses).toEqual([404, 404, 404, 404, 404, 404, 404, 404, 404]);
      const own = await w.outsider.b.get(docs(w.otherOrg.id));
      expect(own.body.items).toHaveLength(1); // only their own
      expect((await prisma.document.findUniqueOrThrow({ where: { id: doc.id } })).title).toBe(
        'Design notes',
      );
    });

    it('rejects malformed ids', async () => {
      expect((await w.member.b.get(`${docs()}/not-a-uuid`)).status).toBe(400);
      expect(
        (await w.member.b.get(`${docs()}/${'0'.repeat(8)}-0000-4000-8000-000000000000`)).status,
      ).toBe(404);
    });

    it('filters by workspace, project and title (wildcards typed by users are not wildcards)', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Platform Team');
      const a = await mk(w.member, { title: 'API guide' });
      const b = await mk(w.member, { title: '100% coverage', projectId: project.id });
      const byProject = await w.member.b.get(`${docs()}?projectId=${project.id}`);
      expect(byProject.body.items.map((d: { id: string }) => d.id)).toEqual([b.id]);
      const byTitle = await w.member.b.get(`${docs()}?q=api`);
      expect(byTitle.body.items.map((d: { id: string }) => d.id)).toEqual([a.id]);
      const percent = await w.member.b.get(`${docs()}?q=%25`);
      expect(percent.body.items.map((d: { id: string }) => d.id)).toEqual([b.id]); // matches the literal "%" only
      const other = await w.member.b.get(`${docs()}?workspaceId=${w.otherWorkspace.id}`);
      expect(other.body.items).toEqual([]);
    });

    it('paginates, newest change first', async () => {
      for (const t of ['one', 'two', 'three']) await mk(w.member, { title: t });
      const first = await w.member.b.get(`${docs()}?limit=2`);
      expect(first.body.total).toBe(3);
      expect(first.body.items.map((d: { title: string }) => d.title)).toEqual(['three', 'two']);
      const second = await w.member.b.get(`${docs()}?limit=2&page=2`);
      expect(second.body.items.map((d: { title: string }) => d.title)).toEqual(['one']);
    });
  });

  describe('renaming and deleting', () => {
    it('lets contributors rename, but not Viewers', async () => {
      const doc = await mk();
      const ok = await w.dev.b.patch(`${docs()}/${doc.id}`).send({ title: 'Better title' });
      expect(ok.status).toBe(200);
      expect(ok.body.document.title).toBe('Better title');
      expect((await w.viewer.b.patch(`${docs()}/${doc.id}`).send({ title: 'x' })).status).toBe(403);
      expect((await w.dev.b.patch(`${docs()}/${doc.id}`).send({ title: '' })).status).toBe(400);
    });

    it('lets only the author or a project manager delete (soft delete)', async () => {
      const doc = await mk(w.member);
      expect((await w.dev.b.delete(`${docs()}/${doc.id}`)).status).toBe(403);
      expect((await w.viewer.b.delete(`${docs()}/${doc.id}`)).status).toBe(403);
      expect((await w.member.b.delete(`${docs()}/${doc.id}`)).status).toBe(204);
      expect((await w.member.b.get(`${docs()}/${doc.id}`)).status).toBe(404);
      expect((await w.member.b.get(docs())).body.items).toEqual([]);
      // kept in the database for recovery
      expect(
        (await prisma.document.findUniqueOrThrow({ where: { id: doc.id } })).deletedAt,
      ).not.toBeNull();

      const second = await mk(w.member, { title: 'Another' });
      expect((await w.pm.b.delete(`${docs()}/${second.id}`)).status).toBe(204);
    });

    it('treats documents of an archived project as read-only', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Old');
      const doc = await mk(w.member, { projectId: project.id });
      await w.pm.b.post(`${API}/organizations/${w.org.id}/projects/${project.id}/archive`);
      const read = await w.member.b.get(`${docs()}/${doc.id}`);
      expect(read.body.document.readOnly).toBe(true);
      expect((await w.member.b.patch(`${docs()}/${doc.id}`).send({ title: 'x' })).status).toBe(409);
      expect((await w.member.b.delete(`${docs()}/${doc.id}`)).status).toBe(409);
    });

    it('keeps the document when its project is deleted', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Short-lived');
      const doc = await mk(w.member, { projectId: project.id });
      await prisma.project.delete({ where: { id: project.id } });
      const after = await w.member.b.get(`${docs()}/${doc.id}`);
      expect(after.status).toBe(200);
      expect(after.body.document.project).toBeNull();
    });
  });

  describe('versions', () => {
    const addVersion = (documentId: string, bytes: number[], label: string | null = null) =>
      prisma.documentVersion.create({
        data: { documentId, yjsSnapshot: Buffer.from(bytes), label, createdById: w.member.id },
      });

    it('lists versions newest first and returns the saved content', async () => {
      const doc = await mk();
      const older = await addVersion(doc.id, [1, 2, 3], 'Milestone');
      await new Promise((r) => setTimeout(r, 10));
      const newer = await addVersion(doc.id, [4, 5, 6, 7]);
      const list = await w.viewer.b.get(`${docs()}/${doc.id}/versions`);
      expect(list.status).toBe(200);
      expect(list.body.versions.map((v: { id: string }) => v.id)).toEqual([newer.id, older.id]);
      expect(list.body.versions[1]).toMatchObject({
        label: 'Milestone',
        sizeBytes: 3,
        createdBy: { id: w.member.id },
      });

      const snapshot = await w.viewer.b.get(`${docs()}/${doc.id}/versions/${older.id}`);
      expect(Buffer.from(snapshot.body.snapshot, 'base64')).toEqual(Buffer.from([1, 2, 3]));
    });

    it("never returns another document's version, or any version of a deleted document", async () => {
      const a = await mk(w.member, { title: 'A' });
      const b = await mk(w.member, { title: 'B' });
      const versionOfB = await addVersion(b.id, [9]);
      expect((await w.member.b.get(`${docs()}/${a.id}/versions/${versionOfB.id}`)).status).toBe(
        404,
      );
      await w.member.b.delete(`${docs()}/${b.id}`);
      expect((await w.member.b.get(`${docs()}/${b.id}/versions`)).status).toBe(404);
      expect((await w.member.b.get(`${docs()}/${b.id}/versions/${versionOfB.id}`)).status).toBe(
        404,
      );
    });
  });
});
