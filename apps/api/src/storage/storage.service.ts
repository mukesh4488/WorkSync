import {
  CreateBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Injectable, Logger, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Readable } from 'node:stream';
import type { Env } from '../config/env';

/**
 * The only place that talks to object storage (S3 API). Locally that is MinIO; in production any
 * S3-compatible service. Files are stored under generated keys, never user-supplied names.
 */
@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  private readonly client?: S3Client;
  private readonly bucket: string;

  constructor(config: ConfigService<Env, true>) {
    this.bucket = config.get('S3_BUCKET', { infer: true });
    const endpoint = config.get('S3_ENDPOINT', { infer: true });
    if (endpoint) {
      this.client = new S3Client({
        endpoint,
        region: config.get('S3_REGION', { infer: true }),
        forcePathStyle: config.get('S3_FORCE_PATH_STYLE', { infer: true }),
        credentials: {
          accessKeyId: config.get('S3_ACCESS_KEY', { infer: true })!,
          secretAccessKey: config.get('S3_SECRET_KEY', { infer: true })!,
        },
      });
    }
  }

  get enabled(): boolean {
    return this.client !== undefined;
  }

  /** Makes sure the bucket exists. A failure is logged, not fatal: the rest of the API keeps working. */
  async onModuleInit(): Promise<void> {
    if (!this.client) {
      this.logger.warn('S3_ENDPOINT is not set: file attachments are disabled.');
      return;
    }
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      try {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
        this.logger.log(`Created storage bucket "${this.bucket}".`);
      } catch (error) {
        this.logger.error(
          `Storage bucket "${this.bucket}" is not available: ${(error as Error).message}`,
        );
      }
    }
  }

  private require(): S3Client {
    if (!this.client) throw new ServiceUnavailableException('File storage is not configured');
    return this.client;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    try {
      await this.require().send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ContentLength: body.length,
        }),
      );
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      this.logger.error(`Storage upload failed: ${(error as Error).message}`);
      throw new ServiceUnavailableException('File storage is temporarily unavailable');
    }
  }

  /** The file as a stream, or null if the object does not exist. */
  async get(key: string): Promise<{ stream: Readable; size?: number } | null> {
    try {
      const res = await this.require().send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return { stream: res.Body as Readable, size: res.ContentLength };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      const name = (error as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'NotFound') return null;
      this.logger.error(`Storage download failed: ${(error as Error).message}`);
      throw new ServiceUnavailableException('File storage is temporarily unavailable');
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.require().send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      return false;
    }
  }

  /** Deletes stored files. Failures are logged, never thrown: the database is the source of truth. */
  async deleteMany(keys: string[]): Promise<void> {
    if (keys.length === 0 || !this.client) return;
    try {
      for (let i = 0; i < keys.length; i += 1000) {
        const chunk = keys.slice(i, i + 1000);
        if (chunk.length === 1) {
          await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: chunk[0]! }));
        } else {
          await this.client.send(
            new DeleteObjectsCommand({
              Bucket: this.bucket,
              Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
            }),
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `Could not delete ${keys.length} stored file(s): ${(error as Error).message}`,
      );
    }
  }
}
