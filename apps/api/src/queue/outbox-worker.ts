import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type IORedis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxHandlerRegistry } from './outbox-handlers';
import { QueueConnection } from './queue-connection';
import { QueueConfig } from './queue.config';

const MAX_ERROR_LENGTH = 500;
const describe = (error: unknown) =>
  (error instanceof Error ? error.message : 'Unknown error').slice(0, MAX_ERROR_LENGTH);

/**
 * Runs the handler for each queued outbox message. A thrown error means "try again" with a
 * growing wait; after the last try the message is marked FAILED with the reason, and stays in
 * the table for a person to look at. A message nobody knows how to handle fails at once.
 */
@Injectable()
export class OutboxWorker implements OnApplicationShutdown {
  private readonly log = new Logger(OutboxWorker.name);
  private worker: Worker | null = null;
  private redis: IORedis | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: OutboxHandlerRegistry,
    private readonly connection: QueueConnection,
    private readonly config: QueueConfig,
  ) {}

  start(concurrency = 5): void {
    if (this.worker) return;
    this.redis = this.connection.newConnection();
    this.worker = new Worker(this.config.queueName, (job) => this.process(job), {
      connection: this.redis,
      prefix: this.config.prefix,
      concurrency,
    });
    this.worker.on('failed', (job, error) => void this.onFailed(job, error));
    this.worker.on('error', (error) => this.log.warn(`Queue error: ${describe(error)}`));
  }

  /** Is the queue worker started and not shutting down? For health checks. */
  isRunning(): boolean {
    return this.worker?.isRunning() ?? false;
  }

  private async process(job: Job): Promise<void> {
    const outboxId = (job.data as { outboxId?: unknown }).outboxId;
    if (typeof outboxId !== 'string') throw new UnrecoverableError('Job has no outbox id');
    const row = await this.prisma.outboxEvent.findUnique({ where: { id: outboxId } });
    if (!row) throw new UnrecoverableError('Outbox message no longer exists');
    const handler = this.registry.get(row.type);
    if (!handler) throw new UnrecoverableError(`No handler for "${row.type}"`);
    await this.prisma.outboxEvent.update({
      where: { id: row.id },
      data: { attempts: job.attemptsMade + 1 },
    });
    await handler({
      id: row.id,
      organizationId: row.organizationId,
      type: row.type,
      payload: row.payload,
      attempt: job.attemptsMade + 1,
    });
    await this.prisma.outboxEvent.update({ where: { id: row.id }, data: { lastError: null } });
  }

  private async onFailed(job: Job | undefined, error: Error): Promise<void> {
    const outboxId = (job?.data as { outboxId?: unknown } | undefined)?.outboxId;
    if (!job || typeof outboxId !== 'string') return;
    const finished =
      error instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
    try {
      await this.prisma.outboxEvent.updateMany({
        where: { id: outboxId },
        data: { lastError: describe(error), ...(finished ? { status: 'FAILED' as const } : {}) },
      });
    } catch (e) {
      this.log.error(`Could not record failure of ${outboxId}: ${describe(e)}`);
    }
    if (finished) this.log.error(`Outbox message ${outboxId} failed for good: ${describe(error)}`);
  }

  async stop(): Promise<void> {
    await this.worker?.close();
    this.redis?.disconnect();
    this.worker = null;
    this.redis = null;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.stop();
  }
}
