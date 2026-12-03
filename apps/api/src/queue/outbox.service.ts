import { Injectable } from '@nestjs/common';
import type { Prisma } from '@worksync/database';

export interface NewOutboxMessage {
  organizationId: string;
  /** What happened, e.g. "github.event.received". Handlers are registered by this name. */
  type: string;
  /** Small, JSON-only facts (ids, not whole records). */
  payload: Prisma.InputJsonValue;
  /** Same key twice = the message is stored once. Makes "store and queue" safe to repeat. */
  dedupeKey?: string;
}

/**
 * The "outbox" (ADR-009): a message is written in the SAME database transaction as the change
 * that caused it, so the two succeed or fail together. A background dispatcher later hands the
 * stored messages to the job queue, so nothing is lost if Redis or the worker is down.
 */
@Injectable()
export class OutboxService {
  add(tx: Prisma.TransactionClient, message: NewOutboxMessage) {
    return tx.outboxEvent.create({
      data: {
        organizationId: message.organizationId,
        type: message.type,
        payload: message.payload,
        dedupeKey: message.dedupeKey,
      },
    });
  }
}
