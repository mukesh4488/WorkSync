import { Injectable } from '@nestjs/common';
import type { Prisma } from '@worksync/database';

/**
 * Thrown when a handler tries to commit effects after it stopped owning its message: the lease ran
 * out, or another worker (or a later run of this one) claimed the message since. Nothing the handler
 * did in that transaction is kept. It is not a failure of the message: whoever owns it now (or
 * recovery, when nobody does) finishes it.
 */
export class LeaseLostError extends Error {
  constructor(readonly outboxId: string) {
    super(`Outbox message ${outboxId} is no longer owned by this run`);
    this.name = 'LeaseLostError';
  }
}

/**
 * The fencing token of one claim of one message: (worker, attempt number). A handler passes its
 * database transaction to `assertOwned` as the LAST statement before it commits. The check locks the
 * message row (`FOR UPDATE`), so a claim by another worker cannot slip in between the check and the
 * commit: either this transaction commits while it still owns the message, or it rolls back
 * everything and nothing it wrote is kept.
 */
export interface OutboxFence {
  assertOwned(tx: Prisma.TransactionClient): Promise<void>;
}

export interface OutboxMessage {
  id: string;
  organizationId: string;
  type: string;
  payload: unknown;
  /** 1 on the first try. A handler can be run more than once for the same message. */
  attempt: number;
  /**
   * Present for every message the worker runs. Absent only when a handler is called directly (tests,
   * tools): then nothing is fenced.
   */
  fence?: OutboxFence;
}

/**
 * A handler MUST be safe to run twice for the same message (delivery is "at least once"):
 * check what is already done before doing it again. Throwing means "try again later".
 */
export type OutboxHandler = (message: OutboxMessage) => Promise<void>;

/** Which code reacts to which kind of outbox message. Features register theirs on start-up. */
@Injectable()
export class OutboxHandlerRegistry {
  private readonly handlers = new Map<string, OutboxHandler>();

  register(type: string, handler: OutboxHandler): void {
    if (this.handlers.has(type)) throw new Error(`An outbox handler for "${type}" already exists`);
    this.handlers.set(type, handler);
  }

  get(type: string): OutboxHandler | undefined {
    return this.handlers.get(type);
  }
}
