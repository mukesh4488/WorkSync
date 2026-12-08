/**
 * Access to an S3-compatible bucket: the application's file storage (read), the offsite backup
 * destination (write, read) and the restore target (write). Everything above this file talks to the
 * `ObjectStore` interface, so tests replace it with an in-memory store.
 *
 * Nothing here deletes an object. A backup credential therefore needs no delete permission, which
 * is the recommended setup (a stolen backup credential cannot erase the backups).
 */
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type CompletedPart,
} from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import type { S3Settings } from './config';

export interface StoredObject {
  key: string;
  size: number;
}

export interface ObjectStore {
  /** Where this store points, for logs and error messages. Never contains a credential. */
  readonly description: string;
  ensureBucket(create: boolean): Promise<void>;
  /** Streams `body` into the object and returns the number of bytes stored. */
  put(key: string, body: AsyncIterable<Buffer | Uint8Array>, contentType?: string): Promise<number>;
  get(key: string): Promise<{ body: Readable; size: number; contentType?: string } | null>;
  head(key: string): Promise<{ size: number } | null>;
  list(prefix: string): AsyncIterable<StoredObject>;
}

const PART_SIZE = 8 * 1024 * 1024; // S3 requires at least 5 MiB for every part but the last

export function createS3Client(settings: S3Settings): S3Client {
  return new S3Client({
    endpoint: settings.endpoint,
    region: settings.region,
    forcePathStyle: settings.forcePathStyle,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    maxAttempts: 3,
    // Some S3-compatible services reject the newer default trailing checksums; ours are in the manifest.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    // Fail in seconds, not minutes, when the storage is unreachable.
    requestHandler: { connectionTimeout: 10_000, requestTimeout: 300_000 },
  });
}

function errorName(error: unknown): string {
  return (error as { name?: string }).name ?? '';
}

export class S3ObjectStore implements ObjectStore {
  readonly description: string;

  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    endpoint: string,
  ) {
    this.description = `${endpoint}/${bucket}`;
  }

  async ensureBucket(create: boolean): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode;
      if (
        status === 404 ||
        errorName(error) === 'NotFound' ||
        errorName(error) === 'NoSuchBucket'
      ) {
        if (!create) {
          throw new Error(
            `bucket "${this.bucket}" does not exist at ${this.description} (create it, or set BACKUP_S3_CREATE_BUCKET=true)`,
          );
        }
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
        return;
      }
      throw new Error(`cannot reach ${this.description}: ${(error as Error).message}`);
    }
  }

  async put(
    key: string,
    body: AsyncIterable<Buffer | Uint8Array>,
    contentType?: string,
  ): Promise<number> {
    const common = {
      Bucket: this.bucket,
      Key: key,
      ...(contentType ? { ContentType: contentType } : {}),
    };
    let total = 0;
    let part: Buffer[] = [];
    let partBytes = 0;
    let uploadId: string | undefined;
    const done: CompletedPart[] = [];

    const sendPart = async (data: Buffer): Promise<void> => {
      if (uploadId === undefined) {
        const created = await this.client.send(new CreateMultipartUploadCommand(common));
        uploadId = created.UploadId;
        if (!uploadId) throw new Error('the storage service did not start a multipart upload');
      }
      const partNumber = done.length + 1;
      const result = await this.client.send(
        new UploadPartCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
          Body: data,
        }),
      );
      done.push({ ETag: result.ETag, PartNumber: partNumber });
    };

    try {
      for await (const chunk of body) {
        const buffer = Buffer.from(chunk);
        total += buffer.length;
        part.push(buffer);
        partBytes += buffer.length;
        if (partBytes >= PART_SIZE) {
          await sendPart(Buffer.concat(part));
          part = [];
          partBytes = 0;
        }
      }
      if (uploadId === undefined) {
        await this.client.send(new PutObjectCommand({ ...common, Body: Buffer.concat(part) }));
        return total;
      }
      if (partBytes > 0) await sendPart(Buffer.concat(part));
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: done },
        }),
      );
      return total;
    } catch (error) {
      if (uploadId !== undefined) {
        await this.client
          .send(
            new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }),
          )
          .catch(() => undefined);
      }
      throw error;
    }
  }

  async get(key: string): Promise<{ body: Readable; size: number; contentType?: string } | null> {
    try {
      const result = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      if (!(result.Body instanceof Readable)) throw new Error('unexpected response body type');
      return {
        body: result.Body,
        size: result.ContentLength ?? 0,
        ...(result.ContentType ? { contentType: result.ContentType } : {}),
      };
    } catch (error) {
      if (errorName(error) === 'NoSuchKey' || errorName(error) === 'NotFound') return null;
      throw error;
    }
  }

  async head(key: string): Promise<{ size: number } | null> {
    try {
      const result = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return { size: result.ContentLength ?? 0 };
    } catch (error) {
      if (errorName(error) === 'NotFound' || errorName(error) === 'NoSuchKey') return null;
      throw error;
    }
  }

  async *list(prefix: string): AsyncGenerator<StoredObject> {
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const item of page.Contents ?? []) {
        if (item.Key !== undefined) yield { key: item.Key, size: item.Size ?? 0 };
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
}

/** In-memory store used by the tests (and nothing else). */
export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, { data: Buffer; contentType?: string }>();
  failPuts = false;
  failGets = false;
  constructor(readonly description = 'memory://bucket') {}

  async ensureBucket(): Promise<void> {
    return;
  }

  async put(
    key: string,
    body: AsyncIterable<Buffer | Uint8Array>,
    contentType?: string,
  ): Promise<number> {
    if (this.failPuts) throw new Error('storage unavailable');
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    const data = Buffer.concat(chunks);
    this.objects.set(key, { data, ...(contentType ? { contentType } : {}) });
    return data.length;
  }

  async get(key: string) {
    if (this.failGets) throw new Error('storage unavailable');
    const found = this.objects.get(key);
    if (!found) return null;
    return {
      body: Readable.from([found.data]),
      size: found.data.length,
      ...(found.contentType ? { contentType: found.contentType } : {}),
    };
  }

  async head(key: string) {
    const found = this.objects.get(key);
    return found ? { size: found.data.length } : null;
  }

  async *list(prefix: string): AsyncGenerator<StoredObject> {
    for (const [key, value] of [...this.objects].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (key.startsWith(prefix)) yield { key, size: value.data.length };
    }
  }
}
