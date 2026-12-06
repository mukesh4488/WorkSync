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
 */
@Injectable()
export class OutboxDispatcher implements OnApplicationShutdown {
  private readonly log = new Logger(OutboxDispatcher.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastRound: number | null = null;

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
