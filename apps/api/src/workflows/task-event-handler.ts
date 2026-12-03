import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { WORKFLOW_TASK_EVENT_TYPES } from '@worksync/shared';
import { OutboxHandlerRegistry, type OutboxMessage } from '../queue/outbox-handlers';

/**
 * TEMPORARY (Phase 10, slice 2). Task events are already written to the outbox, but the workflow
 * engine that reacts to them arrives in slice 3. Until then each event is simply acknowledged,
 * so the worker does not mark it FAILED for lack of a handler. Slice 3 replaces this class.
 */
@Injectable()
export class TaskEventAcknowledger implements OnModuleInit {
  private readonly log = new Logger(TaskEventAcknowledger.name);

  constructor(private readonly registry: OutboxHandlerRegistry) {}

  onModuleInit(): void {
    for (const type of WORKFLOW_TASK_EVENT_TYPES) {
      this.registry.register(type, (message) => this.handle(message));
    }
  }

  async handle(message: OutboxMessage): Promise<void> {
    this.log.debug(`Task event ${message.type} (${message.id}) has no workflow engine yet`);
  }
}
