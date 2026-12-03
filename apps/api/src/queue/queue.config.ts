import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';

/**
 * Settings for the background job system. The numeric values are plain fields (not constants)
 * so tests can make retries fast without waiting for real backoff times.
 */
@Injectable()
export class QueueConfig {
  readonly redisUrl: string | undefined;
  /** Keeps this system's Redis keys apart from anything else (and tests apart from each other). */
  readonly prefix: string;
  readonly queueName = 'outbox';
  /** How many times a job is tried before it is marked FAILED. */
  attempts = 5;
  /** First retry waits this long; each later retry waits twice as long as the one before. */
  backoffMs = 2_000;
  /** How often the dispatcher looks for new outbox messages. */
  pollMs = 1_000;
  /** Most messages handed to the queue in one go. */
  batchSize = 50;
  /** Finished jobs are kept this long, so a repeated hand-over is recognised and ignored. */
  keepCompletedSeconds = 7 * 24 * 3600;

  constructor(config: ConfigService<Env, true>) {
    this.redisUrl = config.get('REDIS_URL', { infer: true });
    this.prefix = config.get('QUEUE_PREFIX', { infer: true });
  }
}
