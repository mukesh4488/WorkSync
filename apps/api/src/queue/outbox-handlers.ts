import { Injectable } from '@nestjs/common';

export interface OutboxMessage {
  id: string;
  organizationId: string;
  type: string;
  payload: unknown;
  /** 1 on the first try. A handler can be run more than once for the same message. */
  attempt: number;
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
