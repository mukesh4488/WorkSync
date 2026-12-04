import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { WORKFLOW_TASK_EVENT_TYPES } from '@worksync/shared';
import { OutboxHandlerRegistry, type OutboxMessage } from '../queue/outbox-handlers';
import { WORKFLOW_EXECUTION_RUN } from './workflow-constants';
import { WorkflowEngine } from './workflow-engine.service';

/** Connects the Phase 9 worker to the workflow engine: one handler per event type. */
@Injectable()
export class WorkflowEventHandler implements OnModuleInit {
  constructor(
    private readonly registry: OutboxHandlerRegistry,
    private readonly engine: WorkflowEngine,
  ) {}

  onModuleInit(): void {
    for (const type of WORKFLOW_TASK_EVENT_TYPES) {
      this.registry.register(type, async (message) => {
        await this.engine.handleEvent(message);
      });
    }
  }
}

/**
 * TEMPORARY (Phase 10, slice 3). Executions are created and queued here; running their steps is
 * slice 4. Until then the queued job is acknowledged and the execution stays QUEUED, untouched.
 * Slice 4 replaces this class.
 */
@Injectable()
export class WorkflowExecutionAcknowledger implements OnModuleInit {
  private readonly log = new Logger(WorkflowExecutionAcknowledger.name);

  constructor(private readonly registry: OutboxHandlerRegistry) {}

  onModuleInit(): void {
    this.registry.register(WORKFLOW_EXECUTION_RUN, async (message) => this.handle(message));
  }

  async handle(message: OutboxMessage): Promise<void> {
    this.log.debug(`Execution job ${message.id} waits for the runner (slice 4)`);
  }
}
