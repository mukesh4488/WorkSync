import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import type { Prisma } from '@worksync/database';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type IORedis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { LeaseLostError, OutboxHandlerRegistry, type OutboxFence } from './outbox-handlers';
import { QueueConnection } from './queue-connection';
import { QueueConfig } from './queue.config';

const MAX_ERROR_LENGTH = 500;
const describe = (error: unknown) =>
  (error instanceof Error ? error.message : 'Unknown error').slice(0, MAX_ERROR_LENGTH);

/**
 * Runs the handler for each queued outbox message, with a durable record of where it is (ADR-040).
 *
 *  1. CLAIM. One atomic UPDATE moves the row from PENDING or DISPATCHED (or from PROCESSING with an
 *     expired lease) to PROCESSING, counts the attempt, and takes a lease for this worker. If the row
 *     is COMPLETED or FAILED, or another worker holds a live lease, nothing is run: a duplicate or
 *     late delivery of the same message does no work.
 *  2. RUN the handler while renewing the lease.
 *  3. FINISH. Success: COMPLETED. An error: back to DISPATCHED with the reason (the queue retries
 *     it with a growing wait), or FAILED after the last attempt, where it stays for a person.
 *
 * FENCING. The claim hands the handler a token (this worker, this attempt number). Every handler
 * writes its effects in a database transaction and calls `fence.assertOwned(tx)` as the last
 * statement before commit: it locks the row and checks that the row is still PROCESSING, still
 * ours, still this attempt, and the lease has not run out (by the clock at that moment, not the
 * transaction's start). Otherwise it throws LeaseLostError and the transaction rolls back, so a
 * worker that was frozen, paused or slow while another took over can never commit an effect. A lease
 * that ran out is not brought back to life by a late heartbeat either; the message must be claimed
 * again. Effects outside the database (live hints after commit) cannot be fenced and are ids-only
 * and repeatable.
 *
 * If the worker dies (or Redis is lost) in the middle, the row stays PROCESSING / DISPATCHED and
 * the dispatcher's recovery finds it by that state. A crash between the handler's last effect and
 * the COMPLETED write means the handler runs again: delivery is "at least once", so handlers are
 * written to be safe to run twice.
 */
@Injectable()
export class OutboxWorker implements OnApplicationShutdown {
  private readonly log = new Logger(OutboxWorker.name);
  private worker: Worker | null = null;
  private redis: IORedis | null = null;
  /** Names this worker in the lease; a new one for every start of the process. */
  private readonly workerId = randomUUID();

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
      lockDuration: this.config.lockDurationMs,
      stalledInterval: this.config.stalledIntervalMs,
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

    const claimed = await this.claim(outboxId);
    if (!claimed) {
      const now = await this.prisma.outboxEvent.findUnique({
        where: { id: outboxId },
        select: { status: true },
      });
      this.log.debug(`Outbox message ${outboxId} not run: it is ${now?.status ?? 'gone'}`);
      return;
    }

    const heartbeat = setInterval(
      () => void this.renew(outboxId, claimed.attempts),
      this.config.leaseMs / 3,
    );
    try {
      await handler({
        id: claimed.id,
        organizationId: claimed.organizationId,
        type: claimed.type,
        payload: claimed.payload,
        attempt: claimed.attempts,
        fence: this.fenceFor(outboxId, claimed.attempts),
      });
    } catch (error) {
      clearInterval(heartbeat);
      if (error instanceof LeaseLostError) {
        // Not ours any more: nothing was committed. Whoever claimed it since finishes it; if nobody
        // did, the row is PROCESSING with an expired lease and recovery re-queues it. Do not touch
        // the row and do not count this as a failed job.
        this.log.warn(`Outbox message ${outboxId} (attempt ${claimed.attempts}): ${error.message}`);
        return;
      }
      const final =
        error instanceof UnrecoverableError ||
        job.attemptsMade + 1 >= (job.opts.attempts ?? 1) ||
        claimed.attempts >= this.config.maxTotalAttempts;
      await this.release(outboxId, claimed.attempts, error, final);
      throw error;
    }
    clearInterval(heartbeat);
    const done = await this.prisma.outboxEvent.updateMany({
      where: {
        id: outboxId,
        status: 'PROCESSING',
        lockedBy: this.workerId,
        attempts: claimed.attempts,
      },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        lastError: null,
        lockedBy: null,
        leaseUntil: null,
      },
    });
    if (done.count === 0) {
      // The lease ran out and someone else took over after this run's last committed effect. Its
      // effects were fenced (or already committed while it still owned the message); the other run
      // finds them done. Worth knowing about.
      this.log.warn(`Outbox message ${outboxId} finished after its lease was taken over`);
    }
  }

  /** The fencing token of one claim; see the class comment. `clock_timestamp()` is the real time now. */
  private fenceFor(id: string, attempt: number): OutboxFence {
    return {
      assertOwned: async (tx: Prisma.TransactionClient) => {
        const rows = await tx.$queryRaw<{ ok: number }[]>`
          SELECT 1 AS "ok" FROM "outbox_events"
          WHERE "id" = ${id}::uuid AND "status" = 'PROCESSING' AND "lockedBy" = ${this.workerId}
            AND "attempts" = ${attempt} AND "leaseUntil" > clock_timestamp()
          FOR UPDATE`;
        if (rows.length === 0) throw new LeaseLostError(id);
      },
    };
  }

  /** The atomic claim described above. Returns the row as claimed, or null when it must not be run. */
  private async claim(id: string): Promise<{
    id: string;
    organizationId: string;
    type: string;
    payload: unknown;
    attempts: number;
  } | null> {
    const rows = await this.prisma.$queryRaw<
      { id: string; organizationId: string; type: string; payload: unknown; attempts: number }[]
    >`
      UPDATE "outbox_events"
      SET "status" = 'PROCESSING',
          "attempts" = "attempts" + 1,
          "lockedBy" = ${this.workerId},
          "leaseUntil" = now() + (${this.config.leaseMs}::double precision * interval '1 millisecond')
      WHERE "id" = ${id}::uuid
        AND ("status" IN ('PENDING', 'DISPATCHED')
             OR ("status" = 'PROCESSING' AND "leaseUntil" < now()))
      RETURNING "id", "organizationId", "type", "payload", "attempts"`;
    return rows[0] ?? null;
  }

  /** Extends the lease of THIS claim, only while it is still live: an expired lease is never revived. */
  private async renew(id: string, attempt: number): Promise<void> {
    try {
      const renewed = await this.prisma.$executeRaw`
        UPDATE "outbox_events"
        SET "leaseUntil" = clock_timestamp() + (${this.config.leaseMs}::double precision * interval '1 millisecond')
        WHERE "id" = ${id}::uuid AND "status" = 'PROCESSING' AND "lockedBy" = ${this.workerId}
          AND "attempts" = ${attempt} AND "leaseUntil" > clock_timestamp()`;
      if (renewed === 0) this.log.warn(`Lease of outbox message ${id} is no longer ours`);
    } catch (e) {
      this.log.warn(`Could not renew the lease of ${id}: ${describe(e)}`);
    }
  }

  /** Hands the row back after a failed attempt: waiting for the retry, or FAILED after the last one. */
  private async release(
    id: string,
    attempt: number,
    error: unknown,
    final: boolean,
  ): Promise<void> {
    try {
      await this.prisma.outboxEvent.updateMany({
        where: { id, status: 'PROCESSING', lockedBy: this.workerId, attempts: attempt },
        data: {
          status: final ? 'FAILED' : 'DISPATCHED',
          lastError: describe(error),
          dispatchedAt: new Date(),
          lockedBy: null,
          leaseUntil: null,
        },
      });
    } catch (e) {
      // The row stays PROCESSING; when the lease runs out recovery picks it up.
      this.log.error(`Could not record the failure of ${id}: ${describe(e)}`);
    }
  }

  /**
   * The queue gave up on a job (all attempts used, or an error no retry can fix). Handler failures
   * are already recorded by `release`; this covers what happens before the claim (a message nobody
   * can handle). A job the queue dropped because its worker stalled is NOT a failure of the message:
   * recovery sees the row's state and decides.
   */
  private async onFailed(job: Job | undefined, error: Error): Promise<void> {
    const outboxId = (job?.data as { outboxId?: unknown } | undefined)?.outboxId;
    if (!job || typeof outboxId !== 'string') return;
    if (/stalled/i.test(error.message)) {
      this.log.warn(`Queue dropped job ${outboxId} (${describe(error)}); recovery will decide`);
      return;
    }
    const finished =
      error instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
    try {
      await this.prisma.outboxEvent.updateMany({
        where: { id: outboxId, status: { in: ['PENDING', 'DISPATCHED'] } },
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
