import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { QueueConnection } from './queue-connection';
import { QueueConfig } from './queue.config';

/**
 * Moves stored outbox messages into the job queue.
 *
 *  - Rows are claimed with FOR UPDATE SKIP LOCKED, so several dispatchers can run at once and
 *    never take the same row.
 *  - The BullMQ job id IS the outbox id. If a hand-over is repeated (a crash after queueing but
 *    before saving "dispatched"), the queue recognises the id and does not run it twice.
 *  - If Redis is down the whole step rolls back: rows stay PENDING and are retried next round.
 *  - Recovery (`recoverStale`, ADR-040): the row's durable state says what is unfinished. A row that
 *    is DISPATCHED for a long time (never started, or waiting for a retry) or PROCESSING with an
 *    expired lease (its worker died) is looked up in the queue. If Redis still holds the job alive
 *    (waiting, delayed, active) nothing is done; if Redis lost it, or keeps only a finished record
 *    of it, it is queued again under the same job id. COMPLETED, FAILED and PENDING rows, and rows
 *    whose worker still renews its lease, are never touched. The worker's claim (outbox-worker.ts)
 *    is the last guard: it refuses to run a message that is COMPLETED or leased by someone else.
 */
@Injectable()
export class OutboxDispatcher implements OnApplicationShutdown {
  private readonly log = new Logger(OutboxDispatcher.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastRound: number | null = null;
  private lastRecovery: number | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: QueueConnection,
    private readonly config: QueueConfig,
  ) {}

  /** When the last background round ended (success or not); null before the first one. For health checks. */
  get lastRoundAt(): number | null {
    return this.lastRound;
  }

  /** One round. Returns how many messages were handed to the queue. */
  async dispatchBatch(): Promise<number> {
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ id: string; type: string }[]>`
          SELECT "id", "type" FROM "outbox_events"
          WHERE "status" = 'PENDING'
          ORDER BY "createdAt", "id"
          LIMIT ${this.config.batchSize}
          FOR UPDATE SKIP LOCKED`;
        if (rows.length === 0) return 0;
        await this.connection.queue.addBulk(
          rows.map((r) => ({
            name: r.type,
            data: { outboxId: r.id },
            opts: {
              jobId: r.id,
              attempts: this.config.attempts,
              backoff: { type: 'exponential', delay: this.config.backoffMs },
              removeOnComplete: { age: this.config.keepCompletedSeconds },
              removeOnFail: false,
            },
          })),
        );
        await tx.outboxEvent.updateMany({
          where: { id: { in: rows.map((r) => r.id) }, status: 'PENDING' },
          data: { status: 'DISPATCHED', dispatchedAt: new Date() },
        });
        return rows.length;
      },
      { timeout: 15_000 },
    );
  }

  /**
   * Queues again the messages that were interrupted or lost. Safe to repeat and to run beside a
   * healthy queue (see the class comment). Returns how many messages were queued again.
   */
  async recoverStale(): Promise<number> {
    const afterMs = this.config.recoverAfterMs;
    const windowMs = this.config.recoverWindowMs;
    const recovered = await this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<
          { id: string; type: string; status: 'DISPATCHED' | 'PROCESSING'; attempts: number }[]
        >`
          SELECT "id", "type", "status", "attempts" FROM "outbox_events"
          WHERE ("status" = 'DISPATCHED'
                 AND "dispatchedAt" < now() - (${afterMs}::double precision * interval '1 millisecond')
                 AND "dispatchedAt" >= now() - (${windowMs}::double precision * interval '1 millisecond'))
             OR ("status" = 'PROCESSING' AND "leaseUntil" < now())
          ORDER BY COALESCE("leaseUntil", "dispatchedAt"), "id"
          LIMIT ${this.config.recoverBatchSize}
          FOR UPDATE SKIP LOCKED`;
        if (rows.length === 0) return 0;

        // Started too many times already: something about this message kills the worker. Stop,
        // visibly (FAILED stays in the table and is logged), instead of looping for ever.
        const exhausted = rows.filter((r) => r.attempts >= this.config.maxTotalAttempts);
        if (exhausted.length > 0) {
          await tx.$executeRaw`
            UPDATE "outbox_events"
            SET "status" = 'FAILED',
                "lastError" = ${`gave up after ${this.config.maxTotalAttempts} starts (worker or queue lost each time)`},
                "lockedBy" = NULL, "leaseUntil" = NULL
            WHERE "id" = ANY(${exhausted.map((r) => r.id)}::uuid[])`;
          for (const r of exhausted) this.log.error(`Outbox message ${r.id} (${r.type}) gave up`);
        }

        // Ask the queue. Only a job that Redis lost, or keeps as a finished record, is queued again.
        const requeue: typeof rows = [];
        for (const r of rows.filter((x) => x.attempts < this.config.maxTotalAttempts)) {
          const job = await this.connection.queue.getJob(r.id);
          if (job) {
            const state = await job.getState();
            if (state !== 'completed' && state !== 'failed') continue; // still alive in Redis
            await job.remove(); // a finished record of work the database says is unfinished
          }
          requeue.push(r);
        }
        if (requeue.length === 0) return 0;
        await this.connection.queue.addBulk(
          requeue.map((r) => ({
            name: r.type,
            data: { outboxId: r.id },
            opts: {
              jobId: r.id,
              attempts: this.config.attempts,
              backoff: { type: 'exponential', delay: this.config.backoffMs },
              removeOnComplete: { age: this.config.keepCompletedSeconds },
              removeOnFail: false,
            },
          })),
        );
        // Back to "handed to the queue", with a fresh time so it is not looked at again for a while.
        await tx.$executeRaw`
          UPDATE "outbox_events"
          SET "status" = 'DISPATCHED', "dispatchedAt" = now(), "lockedBy" = NULL, "leaseUntil" = NULL
          WHERE "id" = ANY(${requeue.map((r) => r.id)}::uuid[]) AND "status" IN ('DISPATCHED', 'PROCESSING')`;
        return requeue.length;
      },
      { timeout: 15_000 },
    );
    return recovered;
  }

  /** Starts looking for new messages on a timer (used by the worker process only). */
  startBackground(): void {
    if (this.timer) return;
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        // Keep going while there is a backlog, then wait for the next tick.
        while ((await this.dispatchBatch()) >= this.config.batchSize) {
          /* more waiting */
        }
        // Then, at start-up and every `recoverEveryMs`, look for messages that Redis lost.
        if (
          this.lastRecovery === null ||
          Date.now() - this.lastRecovery >= this.config.recoverEveryMs
        ) {
          const recovered = await this.recoverStale();
          this.lastRecovery = Date.now();
          if (recovered > 0) {
            this.log.warn(
              `Queued ${recovered} unfinished message(s) again (queue data lost, or a worker stopped mid-way)`,
            );
          }
        }
      } catch (error) {
        this.log.warn(
          `Dispatch round failed: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      } finally {
        this.running = false;
        this.lastRound = Date.now();
      }
    };
    this.timer = setInterval(() => void tick(), this.config.pollMs);
    void tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  onApplicationShutdown(): void {
    this.stop();
  }
}
