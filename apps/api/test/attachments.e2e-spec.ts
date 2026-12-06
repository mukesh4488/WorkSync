import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { StorageService } from '../src/storage/storage.service';
import { TestStorage, useTestStorage } from './fake-s3';
import { browser, createTestApp, resetDatabase, STRONG_PASSWORD } from './helpers';
import { TestUser } from './org-helpers';
import { API, buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

// A real 1x1 PNG image.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const EXE = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), Buffer.alloc(64, 1)]);

/** Collects a download into a Buffer so tests can compare the exact bytes. */
const binary = (res: request.Response, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

// Marks (at load time) whether a real S3 endpoint was configured before the double started.
if (process.env.S3_ENDPOINT) process.env.S3_ENDPOINT_AT_LOAD = '1';

// Runs against a real MinIO when S3_ENDPOINT is set; otherwise against the in-process S3 double.
describe('Attachments (e2e, object storage)', () => {
  let objectStore: TestStorage;
  let app: INestApplication;
  let prisma: PrismaService;
  let storage: StorageService;
  let w: World;
  let project: { id: string };
  let taskId: string;

  beforeAll(async () => {
    objectStore = await useTestStorage();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    storage = app.get(StorageService);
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
    taskId = (await mkTask(w.member, w.org.id, project.id)).id;
  });

  const base = (id = taskId) => `${API}/organizations/${w.org.id}/tasks/${id}/attachments`;
  const upload = (user: TestUser, file: Buffer, name: string, id = taskId, orgId = w.org.id) =>
    user.b.post(`${API}/organizations/${orgId}/tasks/${id}/attachments`).attach('file', file, name);
  const download = (user: TestUser, attachmentId: string, id = taskId) =>
    user.b
      .get(`${base(id)}/${attachmentId}/download`)
      .buffer(true)
      .parse(binary);
  const keyOf = async (attachmentId: string) =>
    (await prisma.attachment.findUniqueOrThrow({ where: { id: attachmentId } })).storageKey;
  /**
   * Every key that is in the test bucket right now. Against a real MinIO this asks the storage
   * server itself (the S3 listing API, with the test's own credentials), so it shows what was
   * really stored; against the in-process double it reads the double's list.
   */
  const storedKeys = async (): Promise<string[]> => {
    if (objectStore.kind === 'fake') return objectStore.fake!.keys('worksync-test-files');
    const s3 = new S3Client({
      endpoint: process.env.S3_ENDPOINT,
      region: process.env.S3_REGION ?? 'us-east-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY!,
        secretAccessKey: process.env.S3_SECRET_KEY!,
      },
    });
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({
          Bucket: 'worksync-test-files',
          ContinuationToken: token,
        }),
      );
      keys.push(...(page.Contents ?? []).map((o) => o.Key!));
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return keys.sort();
  };

  // ============================================================== uploading
  describe('uploading', () => {
    it('stores an image, lists it on the task, and the stored file is byte-for-byte identical', async () => {
      const res = await upload(w.member, PNG, 'logo.png');
      expect(res.status).toBe(201);
      expect(res.body.attachment).toMatchObject({
        fileName: 'logo.png',
        mimeType: 'image/png',
        sizeBytes: PNG.length,
        uploadedBy: { name: 'Mia' },
      });

      const detail = (await w.viewer.b.get(`${API}/organizations/${w.org.id}/tasks/${taskId}`)).body
        .task;
      expect(detail.attachments).toHaveLength(1);
      expect(detail.attachmentCount).toBe(1);

      const key = await keyOf(res.body.attachment.id);
      expect(await storage.exists(key)).toBe(true);
      const file = await download(w.dev, res.body.attachment.id);
      expect(file.status).toBe(200);
      expect(Buffer.compare(file.body as Buffer, PNG)).toBe(0);
    });

    it('accepts pdf, text, csv and json files', async () => {
      for (const [file, name] of [
        [PDF, 'spec.pdf'],
        [Buffer.from('plain notes'), 'notes.txt'],
        [Buffer.from('a,b\n1,2\n'), 'data.csv'],
        [Buffer.from('{"ok":true}'), 'config.json'],
      ] as const) {
        expect((await upload(w.dev, file, name)).status).toBe(201);
      }
      expect(await prisma.attachment.count()).toBe(4);
    });

    it('uses a generated storage key that never contains the file name', async () => {
      const res = await upload(w.member, PNG, 'my secret plan.png');
      const key = await keyOf(res.body.attachment.id);
      expect(key).toMatch(new RegExp(`^org/${w.org.id}/task/${taskId}/[0-9a-f-]{36}$`));
      expect(key).not.toContain('secret');
    });

    it('lets Viewers read but not write', async () => {
      expect((await upload(w.viewer, PNG, 'x.png')).status).toBe(403);
      expect(await prisma.attachment.count()).toBe(0);
    });

    it('requires login and the CSRF header', async () => {
      expect(
        (await request(app.getHttpServer()).post(base()).attach('file', PNG, 'x.png')).status,
      ).toBe(403);
      const anon = browser(app);
      expect((await anon.post(base()).attach('file', PNG, 'x.png')).status).toBe(401);
      expect((await anon.get(`${base()}/${taskId}/download`)).status).toBe(401);
    });
  });

  // ======================================================= what is refused
  describe('refusing dangerous or invalid files', () => {
    it('rejects a program disguised as an image, a PDF or text', async () => {
      for (const name of ['holiday.png', 'invoice.pdf', 'notes.txt', 'photo.jpg']) {
        const res = await upload(w.member, EXE, name);
        expect(res.status).toBe(415);
      }
      expect(await prisma.attachment.count()).toBe(0);
    });

    it('rejects dangerous file types even when the content is harmless', async () => {
      for (const name of [
        'page.html',
        'logo.svg',
        'run.js',
        'tool.exe',
        'script.sh',
        'x.php',
        'noextension',
      ]) {
        expect((await upload(w.member, Buffer.from('hello'), name)).status).toBe(415);
      }
    });

    it('rejects an image whose extension does not match its content', async () => {
      expect((await upload(w.member, PNG, 'photo.txt')).status).toBe(415);
      expect((await upload(w.member, PNG, 'photo.pdf')).status).toBe(415);
    });

    it('ignores a lying Content-Type header (the server looks at the bytes)', async () => {
      const res = await w.member.b
        .post(base())
        .attach('file', EXE, { filename: 'safe.png', contentType: 'image/png' });
      expect(res.status).toBe(415);
    });

    it('rejects empty files, missing files and unexpected form fields', async () => {
      expect((await upload(w.member, Buffer.alloc(0), 'empty.txt')).status).toBe(400);
      expect((await w.member.b.post(base()).send({})).status).toBe(400);
      expect((await w.member.b.post(base()).attach('document', PNG, 'x.png')).status).toBe(400);
      expect(
        (await w.member.b.post(base()).field('note', 'hi').attach('file', PNG, 'x.png')).status,
      ).toBe(400);
      expect(await prisma.attachment.count()).toBe(0);
    });

    it('rejects files over 10 MB without storing anything', async () => {
      const big = Buffer.alloc(10 * 1024 * 1024 + 1, 'a');
      const res = await upload(w.member, big, 'big.txt');
      expect(res.status).toBe(413);
      expect(await prisma.attachment.count()).toBe(0);
    }, 60_000);

    it('accepts a file exactly at the limit', async () => {
      const exact = Buffer.alloc(10 * 1024 * 1024, 'a');
      expect((await upload(w.member, exact, 'limit.txt')).status).toBe(201);
    }, 60_000);

    it('allows at most 25 attachments per task', async () => {
      await prisma.attachment.createMany({
        data: Array.from({ length: 25 }, (_, i) => ({
          organizationId: w.org.id,
          taskId,
          uploadedById: w.member.id,
          fileName: `f${i}.txt`,
          mimeType: 'text/plain; charset=utf-8',
          sizeBytes: 1,
          storageKey: `test/fake/${taskId}/${i}`,
        })),
      });
      const res = await upload(w.member, Buffer.from('one too many'), 'extra.txt');
      expect(res.status).toBe(409);
      expect(await prisma.attachment.count()).toBe(25);
    });

    it('cleans hostile file names', async () => {
      const a = await upload(w.member, Buffer.from('x'), '../../etc/passwd.txt');
      expect(a.body.attachment.fileName).toBe('passwd.txt');
      const b = await upload(w.member, Buffer.from('x'), 'invoice‮fdp.txt');
      expect(b.body.attachment.fileName).toBe('invoicefdp.txt');
      const c = await upload(w.member, Buffer.from('x'), 'résumé.txt');
      expect(c.body.attachment.fileName).toBe('résumé.txt');
    });
  });

  // ============================================================== downloading
  describe('downloading', () => {
    it('always forces a download, with safe headers', async () => {
      const up = await upload(w.member, PNG, 'logo.png');
      const res = await download(w.viewer, up.body.attachment.id);
      expect(res.headers['content-type']).toBe('image/png');
      expect(res.headers['content-disposition']).toMatch(/^attachment;/);
      expect(res.headers['content-disposition']).toContain('filename="logo.png"');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toContain('no-store');
      expect(res.headers['content-security-policy']).toContain('sandbox');
    });

    it('serves HTML-looking text as plain text, never as a web page', async () => {
      const html = Buffer.from('<html><script>alert(1)</script></html>');
      const up = await upload(w.member, html, 'snippet.txt');
      expect(up.status).toBe(201);
      const res = await download(w.member, up.body.attachment.id);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.headers['content-disposition']).toMatch(/^attachment;/);
      expect(Buffer.compare(res.body as Buffer, html)).toBe(0);
    });

    it('keeps the download header safe for odd names and carries non-English names', async () => {
      const up = await upload(w.member, Buffer.from('x'), 'my "report"; final.txt');
      const res = await download(w.member, up.body.attachment.id);
      const header = res.headers['content-disposition'] as string;
      expect(header).not.toMatch(/[\r\n]/);
      expect(header.match(/"/g)).toHaveLength(2);

      const up2 = await upload(w.member, Buffer.from('x'), 'résumé.txt');
      const res2 = await download(w.member, up2.body.attachment.id);
      expect(res2.headers['content-disposition']).toContain(
        "filename*=UTF-8''r%C3%A9sum%C3%A9.txt",
      );
    });

    it('answers 404 if the stored file has gone missing', async () => {
      const up = await upload(w.member, PNG, 'logo.png');
      await storage.deleteMany([await keyOf(up.body.attachment.id)]);
      expect((await download(w.member, up.body.attachment.id)).status).toBe(404);
    });

    // Needs the in-process double: it can be switched to "outage" on demand.
    const withDouble = () => (process.env.S3_ENDPOINT_AT_LOAD ? it.skip : it);
    withDouble()('answers 503 and keeps no database row when the storage is down', async () => {
      const before = await prisma.attachment.count();
      objectStore.fake!.failWith = 500;
      try {
        const res = await upload(w.member, PNG, 'logo.png');
        expect(res.status).toBe(503);
        expect(JSON.stringify(res.body)).not.toMatch(/127\.0\.0\.1|Simulated|S3_/);
      } finally {
        objectStore.fake!.failWith = null;
      }
      expect(await prisma.attachment.count()).toBe(before);
      expect((await upload(w.member, PNG, 'logo.png')).status).toBe(201); // recovers by itself
    });

    // Runs against the real MinIO too: the keys are read back from the storage server's own listing.
    it('never sends a client-chosen name or another organization into a key', async () => {
      const res = await upload(w.member, PNG, '../../etc/passwd.png');
      expect(res.status).toBe(201);
      const key = await keyOf(res.body.attachment.id);
      // generated from the organization, the task and a random id: nothing the client typed
      expect(key).toMatch(
        new RegExp(
          `^org/${w.org.id}/task/${taskId}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
        ),
      );
      const stored = await storedKeys();
      expect(stored).toContain(key);
      expect(stored.length).toBeGreaterThan(0);
      expect(stored.every((k) => !k.includes('..') && !k.includes('passwd'))).toBe(true);
    });

    it('keeps each organization’s files under its own prefix in the storage itself', async () => {
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Globex Files',
      );
      const theirTask = await mkTask(w.outsider, w.otherOrg.id, theirProject.id);
      const mine = await upload(w.member, PNG, 'mine.png');
      const theirs = await upload(w.outsider, PNG, 'theirs.png', theirTask.id, w.otherOrg.id);
      expect([mine.status, theirs.status]).toEqual([201, 201]);
      const myKey = await keyOf(mine.body.attachment.id);
      const theirKey = await keyOf(theirs.body.attachment.id);

      const myPrefix = `org/${w.org.id}/`;
      const theirPrefix = `org/${w.otherOrg.id}/`;
      expect(myKey.startsWith(`${myPrefix}task/${taskId}/`)).toBe(true);
      expect(theirKey.startsWith(`${theirPrefix}task/${theirTask.id}/`)).toBe(true);

      let listed = await storedKeys();
      const mineListed = listed.filter((k) => k.startsWith(myPrefix));
      const theirsListed = listed.filter((k) => k.startsWith(theirPrefix));
      expect(mineListed).toContain(myKey);
      expect(mineListed).not.toContain(theirKey);
      expect(theirsListed).toContain(theirKey);
      expect(theirsListed).not.toContain(myKey);
      // every stored object belongs to exactly one organization prefix
      expect(listed.every((k) => k.startsWith(myPrefix) || k.startsWith(theirPrefix))).toBe(true);

      // deleting my file removes that object from the storage and leaves theirs untouched
      expect((await w.member.b.delete(`${base()}/${mine.body.attachment.id}`)).status).toBe(204);
      listed = await storedKeys();
      expect(listed).not.toContain(myKey);
      expect(listed).toContain(theirKey);
    });
  });

  // ============================================================== deleting
  describe('deleting', () => {
    it('lets the uploader or a project manager delete, and removes the stored file', async () => {
      const mine = await upload(w.member, PNG, 'mine.png');
      const key = await keyOf(mine.body.attachment.id);
      expect((await w.dev.b.delete(`${base()}/${mine.body.attachment.id}`)).status).toBe(403);
      expect((await w.viewer.b.delete(`${base()}/${mine.body.attachment.id}`)).status).toBe(403);
      expect(await storage.exists(key)).toBe(true);

      expect((await w.member.b.delete(`${base()}/${mine.body.attachment.id}`)).status).toBe(204);
      expect(await storage.exists(key)).toBe(false);
      expect(await prisma.attachment.count()).toBe(0);

      const theirs = await upload(w.dev, PNG, 'theirs.png');
      expect((await w.pm.b.delete(`${base()}/${theirs.body.attachment.id}`)).status).toBe(204);
    });

    it('records adding and removing in the project activity', async () => {
      const up = await upload(w.member, PNG, 'logo.png');
      await w.member.b.delete(`${base()}/${up.body.attachment.id}`);
      const types = (
        await w.viewer.b.get(`${API}/organizations/${w.org.id}/projects/${project.id}/activity`)
      ).body.items.map((i: { type: string }) => i.type);
      expect(types).toEqual(expect.arrayContaining(['attachment.added', 'attachment.removed']));
    });

    it('removes stored files when the task (and its subtasks) is deleted', async () => {
      const sub = await mkTask(w.member, w.org.id, project.id, {
        title: 'Sub',
        parentTaskId: taskId,
      });
      const a = await upload(w.member, PNG, 'a.png');
      const b = await upload(w.member, PNG, 'b.png', sub.id);
      const keys = [await keyOf(a.body.attachment.id), await keyOf(b.body.attachment.id)];
      expect(
        (await w.member.b.delete(`${API}/organizations/${w.org.id}/tasks/${taskId}`)).status,
      ).toBe(204);
      expect(await prisma.attachment.count()).toBe(0);
      for (const key of keys) expect(await storage.exists(key)).toBe(false);
    });

    it('removes stored files when the project is deleted', async () => {
      const a = await upload(w.member, PNG, 'a.png');
      const key = await keyOf(a.body.attachment.id);
      await w.pm.b.post(`${API}/organizations/${w.org.id}/projects/${project.id}/archive`);
      const del = await w.pm.b
        .delete(`${API}/organizations/${w.org.id}/projects/${project.id}`)
        .send({ confirmName: 'Platform Team' });
      expect(del.status).toBe(204);
      expect(await storage.exists(key)).toBe(false);
    });

    it('removes stored files when the organization is deleted', async () => {
      const a = await upload(w.member, PNG, 'a.png');
      const key = await keyOf(a.body.attachment.id);
      const del = await w.owner.b
        .delete(`${API}/organizations/${w.org.id}`)
        .send({ confirmName: 'Acme Corp', password: STRONG_PASSWORD });
      expect(del.status).toBe(204);
      expect(await storage.exists(key)).toBe(false);
      // (the world is rebuilt for the remaining tests in this file)
      await resetDatabase(app);
      w = await buildWorld(app);
    });
  });

  // ============================================================ archived
  describe('archived projects', () => {
    it('block uploads and deletes but still allow downloads', async () => {
      const up = await upload(w.member, PNG, 'logo.png');
      await w.pm.b.post(`${API}/organizations/${w.org.id}/projects/${project.id}/archive`);
      expect((await upload(w.member, PNG, 'new.png')).status).toBe(409);
      expect((await w.member.b.delete(`${base()}/${up.body.attachment.id}`)).status).toBe(409);
      expect((await download(w.viewer, up.body.attachment.id)).status).toBe(200);
    });
  });

  // ================================================================ isolation
  describe('tenant isolation', () => {
    it('lets an outsider reach nothing', async () => {
      const up = await upload(w.member, PNG, 'logo.png');
      const id = up.body.attachment.id;
      expect((await upload(w.outsider, PNG, 'x.png')).status).toBe(404);
      expect((await w.outsider.b.get(`${base()}/${id}/download`)).status).toBe(404);
      expect((await w.outsider.b.delete(`${base()}/${id}`)).status).toBe(404);
      expect(await prisma.attachment.count()).toBe(1);
    });

    it('does not expose another organization’s file through your own organization’s URL', async () => {
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Globex Secret',
      );
      const theirTask = await mkTask(w.outsider, w.otherOrg.id, theirProject.id);
      const theirs = await upload(w.outsider, PNG, 'secret.png', theirTask.id, w.otherOrg.id);
      expect(theirs.status).toBe(201);
      const id = theirs.body.attachment.id;

      for (const user of [w.owner, w.admin, w.pm]) {
        // through their task id, through my own task id, deleting, uploading onto their task
        expect((await user.b.get(`${base(theirTask.id)}/${id}/download`)).status).toBe(404);
        expect((await user.b.get(`${base()}/${id}/download`)).status).toBe(404);
        expect((await user.b.delete(`${base(theirTask.id)}/${id}`)).status).toBe(404);
        expect((await upload(user, PNG, 'planted.png', theirTask.id)).status).toBe(404);
      }
      expect(await prisma.attachment.count({ where: { taskId: theirTask.id } })).toBe(1);
      expect(await storage.exists(await keyOf(id))).toBe(true);
    });

    it('does not let an attachment be reached through a different task', async () => {
      const other = await mkTask(w.member, w.org.id, project.id, { title: 'Other' });
      const up = await upload(w.member, PNG, 'logo.png');
      expect(
        (await w.member.b.get(`${base(other.id)}/${up.body.attachment.id}/download`)).status,
      ).toBe(404);
      expect((await w.member.b.delete(`${base(other.id)}/${up.body.attachment.id}`)).status).toBe(
        404,
      );
    });

    it('rejects malformed ids', async () => {
      expect((await w.member.b.get(`${base()}/not-a-uuid/download`)).status).toBe(400);
    });
  });
});
