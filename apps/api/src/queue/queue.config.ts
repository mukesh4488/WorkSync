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
  /**
   * BullMQ's own liveness check: a job whose worker has not renewed its lock for `lockDurationMs` is
   * "stalled", and the next check (every `stalledIntervalMs`) hands it to another worker. The row's
   * lease (below) is the database's version of the same idea and decides whether a re-delivery may run.
   */
  lockDurationMs = 30_000;
  stalledIntervalMs = 30_000;
  /**
   * A worker that runs a handler holds a lease on the outbox row (status PROCESSING). It renews it
   * every third of this time while the handler runs; if the worker dies, the lease runs out and the
   * message is up for recovery. Must be far longer than a pause the process can survive (a garbage
   * collection, a slow database round trip). A handler that keeps running after its lease has run out
   * (frozen process, no renewal) can run twice at once: handlers are idempotent (ADR-009, ADR-040).
   */
  leaseMs = 60_000;
  /**
   * Recovery (ADR-040). A DISPATCHED message (handed to the queue, not started, or waiting for a
   * retry) that has sat this long without a state change is looked for in the queue: if Redis no
   * longer holds it, or holds it only as a finished record, it is queued again under the same job id.
   * Must be far longer than a message legitimately waits in the queue (the whole retry sequence is
   * about 30 seconds: 5 attempts, 2, 4, 8, 16 s).
   */
  recoverAfterMs = 10 * 60_000;
  /** A DISPATCHED message older than this is not replayed by itself: it is reported and left for a person. */
  recoverWindowMs = 7 * 24 * 3600_000;
  /** How often the worker looks for messages to recover. */
  recoverEveryMs = 60_000;
  /** Most messages looked at in one round. */
  recoverBatchSize = 50;
  /**
   * A message that has been started this many times in total (across queue restarts and worker
   * losses) is marked FAILED instead of being queued again: something about it kills the worker.
   */
  maxTotalAttempts = 15;

  constructor(config: ConfigService<Env, true>) {
    this.redisUrl = config.get('REDIS_URL', { infer: true });
    this.prefix = config.get('QUEUE_PREFIX', { infer: true });
  }
}
