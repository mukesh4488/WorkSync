import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';

/**
 * A small in-process object store that speaks just enough of the S3 API (path style) for
 * WorkSync's StorageService: create/head bucket, put/get/head/delete object and multi-delete.
 *
 * WHAT THIS DOUBLE DOES NOT VERIFY (only a real MinIO / S3 run can):
 *  - request signatures (it only checks that an Authorization header is present),
 *  - bucket policies, per-key permissions, versioning, multipart upload, lifecycle rules,
 *  - TLS, real network failures and timeouts, very large objects and stream back-pressure,
 *  - S3 key and bucket-name restrictions beyond a plain "bucket/key" split,
 *  - MinIO-specific behaviour (erasure coding, eventual-consistency edge cases, error wording).
 * It proves WorkSync's own logic: what is stored, under which key, with which headers, and what
 * is removed. The real-MinIO run stays a separate deployment requirement.
 */
interface StoredObject {
  body: Buffer;
  contentType: string;
  etag: string;
  modified: Date;
}

export class FakeS3 {
  private server: Server | undefined;
  private readonly buckets = new Map<string, Map<string, StoredObject>>();
  /** Every request seen, for assertions about what the application sent. */
  readonly requests: { method: string; path: string }[] = [];
  /** Set to make every request fail with this status (simulates an outage). */
  failWith: number | null = null;

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
  }

  /** Keys currently stored in a bucket (sorted). */
  keys(bucket: string): string[] {
    return [...(this.buckets.get(bucket)?.keys() ?? [])].sort();
  }

  object(bucket: string, key: string): StoredObject | undefined {
    return this.buckets.get(bucket)?.get(key);
  }

  private error(res: ServerResponse, status: number, code: string, message: string, head = false) {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;
    res.writeHead(status, {
      'Content-Type': 'application/xml',
      'Content-Length': Buffer.byteLength(xml),
    });
    res.end(head ? undefined : xml);
  }

  private async body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let raw: Buffer = Buffer.concat(chunks);
    // The SDK may send the payload as "aws-chunked": hex-size;signature CRLF data CRLF ... 0 CRLF.
    const sha = String(req.headers['x-amz-content-sha256'] ?? '');
    if (sha.startsWith('STREAMING-')) raw = decodeAwsChunked(raw);
    return raw;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    this.requests.push({ method, path: url.pathname + url.search });
    const head = method === 'HEAD';

    if (!req.headers.authorization) {
      return this.error(res, 403, 'AccessDenied', 'Missing credentials', head);
    }
    if (this.failWith) {
      return this.error(res, this.failWith, 'InternalError', 'Simulated outage', head);
    }

    const [, bucket, ...rest] = decodeURIComponent(url.pathname).split('/');
    const key = rest.join('/');
    if (!bucket) return this.error(res, 400, 'InvalidRequest', 'No bucket', head);

    // ---- bucket level
    if (!key) {
      if (method === 'PUT') {
        if (!this.buckets.has(bucket)) this.buckets.set(bucket, new Map());
        res.writeHead(200).end();
        return;
      }
      const objects = this.buckets.get(bucket);
      if (method === 'HEAD') {
        res.writeHead(objects ? 200 : 404).end();
        return;
      }
      if (!objects) return this.error(res, 404, 'NoSuchBucket', 'No such bucket');
      if (method === 'POST' && url.searchParams.has('delete')) {
        const xml = (await this.body(req)).toString('utf8');
        const keys = [...xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((m) => unescapeXml(m[1]!));
        for (const k of keys) objects.delete(k);
        const out = `<?xml version="1.0" encoding="UTF-8"?><DeleteResult></DeleteResult>`;
        res.writeHead(200, { 'Content-Type': 'application/xml' }).end(out);
        return;
      }
      return this.error(res, 405, 'MethodNotAllowed', 'Not supported by the test double');
    }

    // ---- object level
    const objects = this.buckets.get(bucket);
    if (!objects) return this.error(res, 404, 'NoSuchBucket', 'No such bucket', head);

    if (method === 'PUT') {
      const body = await this.body(req);
      const declared = req.headers['x-amz-decoded-content-length'] ?? req.headers['content-length'];
      if (declared !== undefined && Number(declared) !== body.length) {
        return this.error(res, 400, 'IncompleteBody', 'Body length does not match');
      }
      const etag = `"${createHash('md5').update(body).digest('hex')}"`;
      objects.set(key, {
        body,
        contentType: String(req.headers['content-type'] ?? 'binary/octet-stream'),
        etag,
        modified: new Date(),
      });
      res.writeHead(200, { ETag: etag }).end();
      return;
    }
    const found = objects.get(key);
    if (method === 'GET' || method === 'HEAD') {
      if (!found)
        return this.error(res, 404, 'NoSuchKey', 'The specified key does not exist.', head);
      res.writeHead(200, {
        'Content-Type': found.contentType,
        'Content-Length': found.body.length,
        ETag: found.etag,
        'Last-Modified': found.modified.toUTCString(),
      });
      res.end(head ? undefined : found.body);
      return;
    }
    if (method === 'DELETE') {
      objects.delete(key); // S3 answers 204 whether or not the key existed
      res.writeHead(204).end();
      return;
    }
    return this.error(res, 405, 'MethodNotAllowed', 'Not supported by the test double');
  }
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function decodeAwsChunked(raw: Buffer): Buffer {
  const out: Buffer[] = [];
  let pos = 0;
  while (pos < raw.length) {
    const lineEnd = raw.indexOf('\r\n', pos);
    if (lineEnd < 0) break;
    const size = parseInt(raw.subarray(pos, lineEnd).toString('latin1').split(';')[0]!, 16);
    if (!Number.isFinite(size) || size === 0) break;
    out.push(raw.subarray(lineEnd + 2, lineEnd + 2 + size));
    pos = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(out);
}

export interface TestStorage {
  /** `real` when S3_ENDPOINT points at a real MinIO/S3, `fake` when the in-process double runs. */
  kind: 'real' | 'fake';
  fake?: FakeS3;
  stop(): Promise<void>;
}

/**
 * Call BEFORE creating the test app. Uses the real object storage when S3_ENDPOINT is set in the
 * environment (so a developer machine with MinIO still verifies against MinIO); otherwise starts
 * the in-process double and points the app at it.
 */
export async function useTestStorage(): Promise<TestStorage> {
  if (process.env.S3_ENDPOINT) return { kind: 'real', stop: async () => undefined };
  const fake = new FakeS3();
  process.env.S3_ENDPOINT = await fake.start();
  process.env.S3_ACCESS_KEY = 'test-access-key';
  process.env.S3_SECRET_KEY = 'test-secret-key';
  process.env.S3_FORCE_PATH_STYLE = 'true';
  return {
    kind: 'fake',
    fake,
    stop: async () => {
      await fake.stop();
      delete process.env.S3_ENDPOINT;
      delete process.env.S3_ACCESS_KEY;
      delete process.env.S3_SECRET_KEY;
    },
  };
}
