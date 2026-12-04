import { Injectable, OnModuleInit } from '@nestjs/common';
import { WORKFLOW_TASK_EVENT_TYPES } from '@worksync/shared';
import { OutboxHandlerRegistry } from '../queue/outbox-handlers';
import { WORKFLOW_EXECUTION_RUN } from './workflow-constants';
import { WorkflowEngine } from './workflow-engine.service';
import { WorkflowRunner } from './workflow-runner.service';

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

/** Runs a queued execution when the worker receives its message (ADR-031). */
@Injectable()
export class WorkflowExecutionHandler implements OnModuleInit {
  constructor(
    private readonly registry: OutboxHandlerRegistry,
    private readonly runner: WorkflowRunner,
  ) {}

  onModuleInit(): void {
    this.registry.register(WORKFLOW_EXECUTION_RUN, async (message) => {
      await this.runner.handle(message);
    });
  }
}
