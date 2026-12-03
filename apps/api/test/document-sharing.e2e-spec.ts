import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, resetProjectData, World } from './project-helpers';
import { TestUser } from './org-helpers';

type Doc = { id: string; restricted: boolean; myLevel: string; canShare: boolean };

describe('Document sharing and comments (e2e)', () => {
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
  const mk = async (user: TestUser = w.member, body: Record<string, unknown> = {}) => {
    const res = await user.b
      .post(docs())
      .send({ workspaceId: w.workspace.id, title: 'Salary plan', ...body });
    expect(res.status).toBe(201);
    return res.body.document as Doc;
  };
  const restrict = (user: TestUser, id: string, restricted = true) =>
    user.b.put(`${docs()}/${id}/restricted`).send({ restricted });
  const share = (user: TestUser, id: string, target: TestUser | string, level: string) =>
    user.b
      .put(`${docs()}/${id}/grants`)
      .send({ userId: typeof target === 'string' ? target : target.id, level });
  const restrictedDoc = async (author: TestUser = w.member) => {
    const doc = await mk(author);
    expect((await restrict(author, doc.id)).status).toBe(200);
    return doc;
  };
  const comment = (user: TestUser, id: string, body = 'Looks good') =>
    user.b.post(`${docs()}/${id}/comments`).send({ body });

  // Everyone except the author, Owner and Admin (who have no share).
  const outsiders = () => [w.pm, w.dev, w.viewer];

  describe('switching "restricted" on and off', () => {
    it('new and existing documents are open by default', async () => {
      const doc = await mk();
      expect(doc).toMatchObject({ restricted: false, myLevel: 'EDIT', canShare: true });
      const raw = await prisma.document.findUniqueOrThrow({ where: { id: doc.id } });
      expect(raw.restricted).toBe(false);
    });

    it('lets the author and organization Owners/Admins switch it', async () => {
      const doc = await mk(w.member);
      const res = await restrict(w.member, doc.id);
      expect(res.status).toBe(200);
      expect(res.body.document).toMatchObject({ restricted: true, canShare: true });
      expect((await restrict(w.admin, doc.id, false)).body.document.restricted).toBe(false);
      expect((await restrict(w.owner, doc.id, true)).body.document.restricted).toBe(true);
    });

    it('refuses everybody else: 403 on an open document (they can see it), 404 on a restricted one', async () => {
      const doc = await mk(w.member);
      for (const user of [w.dev, w.pm]) {
        expect((await restrict(user, doc.id)).status).toBe(403);
      }
      expect((await restrict(w.viewer, doc.id)).status).toBe(403); // role check first
      expect((await restrict(w.outsider, doc.id)).status).toBe(404);
      await restrict(w.member, doc.id);
      for (const user of [w.dev, w.pm]) {
        expect((await restrict(user, doc.id, false)).status).toBe(404);
      }
      expect((await prisma.document.findUniqueOrThrow({ where: { id: doc.id } })).restricted).toBe(
        true,
      );
    });

    it('writes an audit entry and validates the body', async () => {
      const doc = await mk();
      await restrict(w.member, doc.id);
      await new Promise((r) => setTimeout(r, 50));
      const log = await prisma.auditLog.findFirst({ where: { action: 'document.restricted' } });
      expect(log).toMatchObject({ actorId: w.member.id, targetId: doc.id });
      expect((await w.member.b.put(`${docs()}/${doc.id}/restricted`).send({})).status).toBe(400);
      expect(
        (await w.member.b.put(`${docs()}/${doc.id}/restricted`).send({ restricted: 'yes' })).status,
      ).toBe(400);
    });
  });

  describe('a restricted document does not exist for people without access', () => {
    it('is 404 on every route for them, exactly like a missing document', async () => {
      const doc = await restrictedDoc();
      const missing = '00000000-0000-4000-8000-000000000000';
      const probe = (user: TestUser, id: string) => [
        user.b.get(`${docs()}/${id}`),
        user.b.patch(`${docs()}/${id}`).send({ title: 'x' }),
        user.b.delete(`${docs()}/${id}`),
        user.b.get(`${docs()}/${id}/versions`),
        user.b.get(`${docs()}/${id}/versions/${missing}`),
        user.b.get(`${docs()}/${id}/comments`),
        user.b.post(`${docs()}/${id}/comments`).send({ body: 'hi' }),
        user.b.get(`${docs()}/${id}/grants`),
        user.b.put(`${docs()}/${id}/grants`).send({ userId: user.id, level: 'EDIT' }),
        user.b.put(`${docs()}/${id}/restricted`).send({ restricted: false }),
      ];
      for (const user of [w.pm, w.dev]) {
        const real = await Promise.all(probe(user, doc.id));
        const fake = await Promise.all(probe(user, missing));
        expect(real.map((r) => r.status)).toEqual(fake.map((r) => r.status));
        expect(real.map((r) => r.status)).toEqual(Array(10).fill(404));
        expect(real.map((r) => JSON.stringify(r.body.message))).toEqual(
          fake.map((r) => JSON.stringify(r.body.message)),
        );
      }
      // Viewers hit the role check on write routes (403) and 404 on reads, never revealing anything.
      expect((await w.viewer.b.get(`${docs()}/${doc.id}`)).status).toBe(404);
      expect((await w.viewer.b.get(`${docs()}/${doc.id}/comments`)).status).toBe(404);
    });

    it('is left out of the list and the total for them, but present for those with access', async () => {
      const open = await mk(w.member, { title: 'Open one' });
      const secret = await restrictedDoc(w.member);
      const ids = (res: { body: { items: { id: string }[] } }) => res.body.items.map((d) => d.id);
      for (const user of outsiders()) {
        const res = await user.b.get(docs());
        expect(ids(res)).toEqual([open.id]);
        expect(res.body.total).toBe(1);
        const search = await user.b.get(`${docs()}?q=Salary`);
        expect(search.body.total).toBe(0);
      }
      for (const user of [w.member, w.owner, w.admin]) {
        const res = await user.b.get(docs());
        expect(ids(res).sort()).toEqual([open.id, secret.id].sort());
        expect(res.body.total).toBe(2);
      }
    });

    it('does not appear through another organization either', async () => {
      const secret = await restrictedDoc();
      expect((await w.outsider.b.get(`${docs(w.otherOrg.id)}/${secret.id}`)).status).toBe(404);
      expect((await w.outsider.b.get(`${docs()}/${secret.id}`)).status).toBe(404);
      expect((await w.outsider.b.get(`${docs(w.otherOrg.id)}`)).body.total).toBe(0);
    });

    it('stays open to the author, the Owner and Admins, who can see who it is shared with', async () => {
      const doc = await restrictedDoc(w.dev);
      for (const user of [w.dev, w.owner, w.admin]) {
        const res = await user.b.get(`${docs()}/${doc.id}`);
        expect(res.status).toBe(200);
        expect(res.body.document).toMatchObject({ restricted: true, myLevel: 'EDIT' });
        expect((await user.b.get(`${docs()}/${doc.id}/grants`)).status).toBe(200);
      }
    });

    it('does not let a project manager in just because of the role', async () => {
      const doc = await restrictedDoc(w.member);
      expect((await w.pm.b.get(`${docs()}/${doc.id}`)).status).toBe(404);
      expect((await w.pm.b.delete(`${docs()}/${doc.id}`)).status).toBe(404);
    });
  });

  describe('sharing', () => {
    it('gives each person exactly the level they were given', async () => {
      const doc = await restrictedDoc(w.member);
      expect((await share(w.member, doc.id, w.dev, 'EDIT')).status).toBe(200);
      expect((await share(w.member, doc.id, w.pm, 'COMMENT')).status).toBe(200);
      expect((await share(w.member, doc.id, w.viewer, 'VIEW')).status).toBe(200);

      const level = async (u: TestUser) =>
        (await u.b.get(`${docs()}/${doc.id}`)).body.document.myLevel;
      expect(await level(w.dev)).toBe('EDIT');
      expect(await level(w.pm)).toBe('COMMENT');
      expect(await level(w.viewer)).toBe('VIEW');

      // edit: rename ok; comment: comment ok but no rename; view: read only
      expect((await w.dev.b.patch(`${docs()}/${doc.id}`).send({ title: 'By dev' })).status).toBe(
        200,
      );
      expect((await w.pm.b.patch(`${docs()}/${doc.id}`).send({ title: 'No' })).status).toBe(403);
      expect((await comment(w.pm, doc.id)).status).toBe(201);
      expect((await comment(w.viewer, doc.id)).status).toBe(403);
      expect((await w.viewer.b.get(`${docs()}/${doc.id}/comments`)).status).toBe(200);
      expect((await w.viewer.b.patch(`${docs()}/${doc.id}`).send({ title: 'No' })).status).toBe(
        403,
      );
    });

    it('appears in their document list once shared', async () => {
      const doc = await restrictedDoc(w.member);
      expect((await w.dev.b.get(docs())).body.total).toBe(0);
      await share(w.member, doc.id, w.dev, 'VIEW');
      expect((await w.dev.b.get(docs())).body.items.map((d: Doc) => d.id)).toEqual([doc.id]);
    });

    it('changes a level by sharing again, and lists the shares for those who manage them', async () => {
      const doc = await restrictedDoc(w.member);
      await share(w.member, doc.id, w.dev, 'VIEW');
      const res = await share(w.member, doc.id, w.dev, 'EDIT');
      expect(res.body.grants).toHaveLength(1);
      expect(res.body.grants[0]).toMatchObject({ level: 'EDIT', user: { id: w.dev.id } });
      expect((await w.dev.b.get(`${docs()}/${doc.id}/grants`)).status).toBe(403); // not a manager
    });

    it('never gives more than the organization role allows (Viewers stay read only)', async () => {
      const doc = await restrictedDoc(w.member);
      expect((await share(w.member, doc.id, w.viewer, 'EDIT')).status).toBe(400);
      expect((await share(w.member, doc.id, w.viewer, 'COMMENT')).status).toBe(400);
      expect((await share(w.member, doc.id, w.viewer, 'VIEW')).status).toBe(200);
      // Even if the role is lowered AFTER the share, the ceiling applies when it is used.
      await share(w.member, doc.id, w.dev, 'EDIT');
      await prisma.organizationMember.updateMany({
        where: { organizationId: w.org.id, userId: w.dev.id },
        data: { role: 'VIEWER' },
      });
      try {
        const res = await w.dev.b.get(`${docs()}/${doc.id}`);
        expect(res.body.document.myLevel).toBe('VIEW');
        expect((await w.dev.b.patch(`${docs()}/${doc.id}`).send({ title: 'x' })).status).toBe(403);
        expect((await comment(w.dev, doc.id)).status).toBe(403);
      } finally {
        await prisma.organizationMember.updateMany({
          where: { organizationId: w.org.id, userId: w.dev.id },
          data: { role: 'DEVELOPER' },
        });
      }
    });

    it('cannot be used to climb: someone given EDIT cannot share, restrict or see the share list', async () => {
      const doc = await restrictedDoc(w.member);
      await share(w.member, doc.id, w.dev, 'EDIT');
      expect((await share(w.dev, doc.id, w.pm, 'EDIT')).status).toBe(403);
      expect((await restrict(w.dev, doc.id, false)).status).toBe(403);
      expect((await w.dev.b.get(`${docs()}/${doc.id}/grants`)).status).toBe(403);
      expect((await w.dev.b.delete(`${docs()}/${doc.id}/grants/${w.dev.id}`)).status).toBe(403);
      expect((await w.pm.b.get(`${docs()}/${doc.id}`)).status).toBe(404); // still hidden
    });

    it('only works for active members of this organization', async () => {
      const doc = await restrictedDoc(w.member);
      expect((await share(w.member, doc.id, w.outsider, 'VIEW')).status).toBe(404);
      expect(
        (await share(w.member, doc.id, '00000000-0000-4000-8000-000000000000', 'VIEW')).status,
      ).toBe(404);
      await prisma.user.update({ where: { id: w.dev.id }, data: { isActive: false } });
      try {
        expect((await share(w.member, doc.id, w.dev, 'VIEW')).status).toBe(404);
      } finally {
        await prisma.user.update({ where: { id: w.dev.id }, data: { isActive: true } });
      }
      expect(await prisma.documentPermission.count()).toBe(0);
    });

    it('refuses pointless or invalid shares', async () => {
      const doc = await restrictedDoc(w.member);
      expect((await share(w.member, doc.id, w.member, 'VIEW')).status).toBe(400); // the author
      expect((await share(w.member, doc.id, w.admin, 'VIEW')).status).toBe(400); // already has access
      expect((await share(w.member, doc.id, w.owner, 'VIEW')).status).toBe(400);
      expect((await share(w.member, doc.id, w.dev, 'ROOT')).status).toBe(400);
      expect((await share(w.member, doc.id, 'not-an-id', 'VIEW')).status).toBe(400);
      expect(await prisma.documentPermission.count()).toBe(0);
    });

    it('refuses sharing from Viewers and outsiders of the organization', async () => {
      const doc = await restrictedDoc(w.member);
      expect((await share(w.viewer, doc.id, w.dev, 'VIEW')).status).toBe(403);
      expect((await share(w.outsider, doc.id, w.dev, 'VIEW')).status).toBe(404);
      expect(
        (
          await w.outsider.b
            .put(`${docs(w.otherOrg.id)}/${doc.id}/grants`)
            .send({ userId: w.dev.id, level: 'VIEW' })
        ).status,
      ).toBe(404);
    });

    it('lets an Admin share a document they did not write', async () => {
      const doc = await restrictedDoc(w.member);
      expect((await share(w.admin, doc.id, w.dev, 'COMMENT')).status).toBe(200);
      expect((await w.dev.b.get(`${docs()}/${doc.id}`)).status).toBe(200);
    });

    it('takes access away at once when un-shared, and records who did what', async () => {
      const doc = await restrictedDoc(w.member);
      await share(w.member, doc.id, w.dev, 'EDIT');
      expect((await w.dev.b.get(`${docs()}/${doc.id}`)).status).toBe(200);
      const res = await w.member.b.delete(`${docs()}/${doc.id}/grants/${w.dev.id}`);
      expect(res.status).toBe(200);
      expect(res.body.grants).toEqual([]);
      expect((await w.dev.b.get(`${docs()}/${doc.id}`)).status).toBe(404);
      expect((await w.dev.b.get(`${docs()}/${doc.id}/comments`)).status).toBe(404);
      expect((await w.dev.b.patch(`${docs()}/${doc.id}`).send({ title: 'x' })).status).toBe(404);
      expect((await w.member.b.delete(`${docs()}/${doc.id}/grants/${w.dev.id}`)).status).toBe(404);
      await new Promise((r) => setTimeout(r, 50));
      const actions = (await prisma.auditLog.findMany({ orderBy: { createdAt: 'asc' } })).map(
        (l) => l.action,
      );
      expect(actions).toEqual(
        expect.arrayContaining(['document.restricted', 'document.shared', 'document.unshared']),
      );
    });

    it('switching to restricted hides an open document at once; switching back restores it with the shares kept', async () => {
      const doc = await mk(w.member);
      expect((await w.dev.b.get(`${docs()}/${doc.id}`)).status).toBe(200);
      await restrict(w.member, doc.id);
      expect((await w.dev.b.get(`${docs()}/${doc.id}`)).status).toBe(404);
      await share(w.member, doc.id, w.pm, 'VIEW');
      await restrict(w.member, doc.id, false);
      expect((await w.dev.b.get(`${docs()}/${doc.id}`)).status).toBe(200);
      expect(await prisma.documentPermission.count()).toBe(1);
    });

    it('on an open document a share changes nothing (everyone already has their role’s access)', async () => {
      const doc = await mk(w.member);
      await share(w.member, doc.id, w.dev, 'VIEW');
      expect(
        (await w.dev.b.patch(`${docs()}/${doc.id}`).send({ title: 'Still allowed' })).status,
      ).toBe(200);
    });

    it('ends when the person is removed from the organization: re-inviting does not restore it', async () => {
      const doc = await restrictedDoc(w.member);
      await share(w.member, doc.id, w.dev, 'EDIT');
      const removed = await w.owner.b.delete(
        `${API}/organizations/${w.org.id}/members/${w.dev.id}`,
      );
      expect(removed.status).toBe(204);
      expect(await prisma.documentPermission.count({ where: { userId: w.dev.id } })).toBe(0);
      await prisma.organizationMember.create({
        data: { organizationId: w.org.id, userId: w.dev.id, role: 'DEVELOPER' },
      });
      expect((await w.dev.b.get(`${docs()}/${doc.id}`)).status).toBe(404);
    });

    it('ends when the person leaves on their own', async () => {
      const doc = await restrictedDoc(w.member);
      await share(w.member, doc.id, w.pm, 'VIEW');
      const left = await w.pm.b.post(`${API}/organizations/${w.org.id}/leave`);
      expect([200, 204]).toContain(left.status);
      expect(await prisma.documentPermission.count({ where: { userId: w.pm.id } })).toBe(0);
      await prisma.organizationMember.create({
        data: { organizationId: w.org.id, userId: w.pm.id, role: 'PROJECT_MANAGER' },
      });
    });

    it('is deleted with the document and does not follow a soft-deleted document', async () => {
      const doc = await restrictedDoc(w.member);
      await share(w.member, doc.id, w.dev, 'EDIT');
      expect((await w.member.b.delete(`${docs()}/${doc.id}`)).status).toBe(204);
      expect((await w.dev.b.get(`${docs()}/${doc.id}`)).status).toBe(404);
      expect((await w.member.b.get(`${docs()}/${doc.id}/comments`)).status).toBe(404);
    });
  });

  describe('deleting and renaming a restricted document', () => {
    it('lets a person with EDIT rename but only the author or a project manager with access delete', async () => {
      const doc = await restrictedDoc(w.member);
      await share(w.member, doc.id, w.dev, 'EDIT');
      expect((await w.dev.b.patch(`${docs()}/${doc.id}`).send({ title: 'New' })).status).toBe(200);
      expect((await w.dev.b.delete(`${docs()}/${doc.id}`)).status).toBe(403);
      expect((await w.admin.b.delete(`${docs()}/${doc.id}`)).status).toBe(204);
    });

    it('does not let a View-only person delete even if they manage projects', async () => {
      const doc = await restrictedDoc(w.member);
      await share(w.member, doc.id, w.pm, 'VIEW');
      expect((await w.pm.b.delete(`${docs()}/${doc.id}`)).status).toBe(403);
    });
  });

  describe('archived projects', () => {
    it('stay read only: no sharing, restricting or commenting changes', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Old');
      const doc = await mk(w.member, { projectId: project.id });
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } });
      expect((await restrict(w.member, doc.id)).status).toBe(409);
      expect((await share(w.member, doc.id, w.dev, 'VIEW')).status).toBe(409);
      expect((await comment(w.member, doc.id)).status).toBe(409);
      expect((await w.member.b.get(`${docs()}/${doc.id}/comments`)).status).toBe(200);
    });

    it('do not open a restricted document to anybody new', async () => {
      const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Old2');
      const doc = await mk(w.member, { projectId: project.id });
      await restrict(w.member, doc.id);
      await share(w.member, doc.id, w.dev, 'EDIT');
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } });
      const res = await w.dev.b.get(`${docs()}/${doc.id}`);
      expect(res.body.document).toMatchObject({ myLevel: 'VIEW', readOnly: true });
      expect((await w.pm.b.get(`${docs()}/${doc.id}`)).status).toBe(404);
    });
  });

  describe('comments', () => {
    it('lets contributors comment, in order, as plain text', async () => {
      const doc = await mk(w.member);
      const nasty = '<img src=x onerror=alert(1)> & "quotes"';
      const first = await comment(w.dev, doc.id, `  ${nasty}  `);
      expect(first.status).toBe(201);
      expect(first.body.comment).toMatchObject({
        body: nasty,
        author: { id: w.dev.id },
        resolved: false,
        editedAt: null,
        canEdit: true,
        canDelete: true,
      });
      await comment(w.member, doc.id, 'Second');
      const list = await w.viewer.b.get(`${docs()}/${doc.id}/comments`);
      expect(list.status).toBe(200);
      expect(list.body.comments.map((c: { body: string }) => c.body)).toEqual([nasty, 'Second']);
      expect(list.body.comments[0]).toMatchObject({ canEdit: false, canDelete: false });
    });

    it('refuses Viewers (403) and outsiders (404), and validates the text', async () => {
      const doc = await mk(w.member);
      expect((await comment(w.viewer, doc.id)).status).toBe(403);
      expect((await comment(w.outsider, doc.id)).status).toBe(404);
      expect((await comment(w.dev, doc.id, '   ')).status).toBe(400);
      expect((await comment(w.dev, doc.id, 'x'.repeat(2001))).status).toBe(400);
      expect((await comment(w.dev, doc.id, 'x'.repeat(2000))).status).toBe(201);
      expect((await w.dev.b.post(`${docs()}/${doc.id}/comments`).send({})).status).toBe(400);
      expect(await prisma.documentComment.count()).toBe(1);
    });

    it('has a database rule against blank or oversized text, even if the API were bypassed', async () => {
      const doc = await mk(w.member);
      await expect(
        prisma.documentComment.create({
          data: { documentId: doc.id, authorId: w.dev.id, body: '  ' },
        }),
      ).rejects.toThrow();
      await expect(
        prisma.documentComment.create({
          data: { documentId: doc.id, authorId: w.dev.id, body: 'x'.repeat(2001) },
        }),
      ).rejects.toThrow();
    });

    it('lets only the author edit, anyone who can comment resolve, and marks edits', async () => {
      const doc = await mk(w.member);
      const { id } = (await comment(w.dev, doc.id, 'Draft')).body.comment;
      const url = `${docs()}/${doc.id}/comments/${id}`;
      expect((await w.pm.b.patch(url).send({ body: 'Hijack' })).status).toBe(403);
      expect((await w.viewer.b.patch(url).send({ resolved: true })).status).toBe(403);
      const edited = await w.dev.b.patch(url).send({ body: 'Final' });
      expect(edited.body.comment).toMatchObject({ body: 'Final', canEdit: true });
      expect(edited.body.comment.editedAt).not.toBeNull();
      const resolved = await w.pm.b.patch(url).send({ resolved: true });
      expect(resolved.body.comment).toMatchObject({ resolved: true, body: 'Final' });
      expect((await w.pm.b.patch(url).send({ resolved: false })).body.comment.resolved).toBe(false);
      expect((await w.dev.b.patch(url).send({})).status).toBe(400);
    });

    it('lets the author of a comment, the document author and Admins delete it, nobody else', async () => {
      const doc = await mk(w.member);
      const mkc = async (u: TestUser) => (await comment(u, doc.id)).body.comment.id as string;
      const url = (id: string) => `${docs()}/${doc.id}/comments/${id}`;
      const a = await mkc(w.dev);
      expect((await w.pm.b.delete(url(a))).status).toBe(403);
      expect((await w.viewer.b.delete(url(a))).status).toBe(403);
      expect((await w.dev.b.delete(url(a))).status).toBe(204);
      const b = await mkc(w.dev);
      expect((await w.member.b.delete(url(b))).status).toBe(204); // the document author
      const c = await mkc(w.dev);
      expect((await w.admin.b.delete(url(c))).status).toBe(204);
      expect(await prisma.documentComment.count()).toBe(0);
    });

    it('cannot reach a comment through the wrong document', async () => {
      const mine = await mk(w.member);
      const other = await mk(w.member, { title: 'Other' });
      const secret = await restrictedDoc(w.admin);
      const id = (await comment(w.admin, secret.id, 'secret')).body.comment.id as string;
      for (const doc of [mine, other]) {
        const url = `${docs()}/${doc.id}/comments/${id}`;
        expect((await w.dev.b.patch(url).send({ resolved: true })).status).toBe(404);
        expect((await w.dev.b.delete(url)).status).toBe(404);
        expect((await w.admin.b.delete(url)).status).toBe(404);
      }
      expect((await prisma.documentComment.findUniqueOrThrow({ where: { id } })).body).toBe(
        'secret',
      );
    });

    it('are invisible and untouchable for people without access to a restricted document', async () => {
      const doc = await restrictedDoc(w.member);
      const id = (await comment(w.member, doc.id, 'private')).body.comment.id as string;
      const url = `${docs()}/${doc.id}/comments`;
      for (const user of [w.dev, w.pm, w.viewer, w.outsider]) {
        expect((await user.b.get(url)).status).toBe(404);
        const writeStatus = user === w.viewer ? 403 : 404; // Viewers hit the role check first
        expect((await user.b.patch(`${url}/${id}`).send({ resolved: true })).status).toBe(
          writeStatus,
        );
        expect((await user.b.delete(`${url}/${id}`)).status).toBe(writeStatus);
      }
      expect(await prisma.documentComment.count()).toBe(1);
    });

    it('become unreachable again as soon as the share ends', async () => {
      const doc = await restrictedDoc(w.member);
      await share(w.member, doc.id, w.dev, 'COMMENT');
      const id = (await comment(w.dev, doc.id, 'mine')).body.comment.id as string;
      await w.member.b.delete(`${docs()}/${doc.id}/grants/${w.dev.id}`);
      expect((await w.dev.b.get(`${docs()}/${doc.id}/comments`)).status).toBe(404);
      expect((await w.dev.b.delete(`${docs()}/${doc.id}/comments/${id}`)).status).toBe(404);
    });

    it('does not let a View-only person edit or delete their old comment after being downgraded', async () => {
      const doc = await restrictedDoc(w.member);
      await share(w.member, doc.id, w.dev, 'COMMENT');
      const id = (await comment(w.dev, doc.id, 'mine')).body.comment.id as string;
      await share(w.member, doc.id, w.dev, 'VIEW');
      const url = `${docs()}/${doc.id}/comments/${id}`;
      expect((await w.dev.b.patch(url).send({ body: 'changed' })).status).toBe(403);
      expect((await w.dev.b.delete(url)).status).toBe(403);
    });
  });

  describe('versions of a restricted document', () => {
    it('are only readable by people with access', async () => {
      const doc = await restrictedDoc(w.member);
      const version = await prisma.documentVersion.create({
        data: { documentId: doc.id, yjsSnapshot: Buffer.from([1, 2, 3]), label: 'v1' },
      });
      const url = `${docs()}/${doc.id}/versions`;
      for (const user of [w.dev, w.viewer, w.outsider]) {
        expect((await user.b.get(url)).status).toBe(404);
        expect((await user.b.get(`${url}/${version.id}`)).status).toBe(404);
      }
      expect((await w.member.b.get(`${url}/${version.id}`)).status).toBe(200);
      await share(w.member, doc.id, w.dev, 'VIEW');
      expect((await w.dev.b.get(`${url}/${version.id}`)).status).toBe(200);
    });
  });
});
