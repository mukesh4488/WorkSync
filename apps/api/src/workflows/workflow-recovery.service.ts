import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from '../queue/outbox.service';
import { WORKFLOW_EXECUTION_RUN, type WorkflowExecutionRunPayload } from './workflow-constants';

const MINUTE = 60_000;

/**
 * Finds executions that are still waiting although they should have run long ago (their job was
 * lost, or they were created before the runner existed) and queues a fresh run message for each.
 * Safe to repeat: running an execution is idempotent and locked, a finished one is a no-op. At most
 * one recovery message per execution per `olderThanMs`, so a stuck execution cannot flood the outbox.
 */
@Injectable()
export class WorkflowRecovery implements OnApplicationShutdown {
  private readonly log = new Logger(WorkflowRecovery.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  /** Queues a run message for each stale execution. Returns how many. */
  async requeueStale(olderThanMs = 5 * MINUTE, limit = 100): Promise<number> {
    const cutoff = new Date(Date.now() - olderThanMs);
    return this.prisma.$transaction(async (tx) => {
      const stale = await tx.$queryRaw<
        { id: string; organizationId: string; workflowId: string }[]
      >`
        SELECT e."id", e."organizationId", e."workflowId"
        FROM "workflow_executions" e
        WHERE e."status" IN ('QUEUED', 'RUNNING')
          AND e."createdAt" < ${cutoff}
          AND NOT EXISTS (
            SELECT 1 FROM "outbox_events" o
            WHERE o."type" = ${WORKFLOW_EXECUTION_RUN}
              AND o."createdAt" >= ${cutoff}
              AND o."organizationId" = e."organizationId"
              AND o."payload"->>'executionId' = e."id"::text)
        ORDER BY e."createdAt"
        LIMIT ${limit}`;
      for (const e of stale) {
        const payload: WorkflowExecutionRunPayload = {
          executionId: e.id,
          workflowId: e.workflowId,
        };
        await this.outbox.add(tx, {
          organizationId: e.organizationId,
          type: WORKFLOW_EXECUTION_RUN,
          payload,
          dedupeKey: `${WORKFLOW_EXECUTION_RUN}:${e.id}:recovery:${Date.now()}`,
        });
      }
      return stale.length;
    });
  }

  /** Looks now, then every few minutes (used by the worker process only). */
  startBackground(everyMs = 5 * MINUTE): void {
    if (this.timer) return;
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        const n = await this.requeueStale(everyMs);
        if (n) this.log.log(`Re-queued ${n} stale workflow execution(s)`);
      } catch (error) {
        this.log.warn(
          `Recovery round failed: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => void tick(), everyMs);
    this.timer.unref();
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
