import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { TasksModule } from '../tasks/tasks.module';
import { WorkflowsController } from './workflows.controller';
import { WorkflowsService } from './workflows.service';
import { WorkflowDefinitionChecker } from './definition-checks';
import { WorkflowDryRun } from './workflow-dry-run.service';
import { WorkflowActionRegistry } from './action-registry';
import { TaskActions } from './task-actions';
import { WorkflowEngine } from './workflow-engine.service';
import { WorkflowEventHandler, WorkflowExecutionHandler } from './workflow-event-handler';
import { WorkflowRecovery } from './workflow-recovery.service';
import { WorkflowRunner } from './workflow-runner.service';

@Module({
  controllers: [WorkflowsController],
  imports: [QueueModule, TasksModule],
  providers: [
    WorkflowsService,
    WorkflowDefinitionChecker,
    WorkflowDryRun,
    WorkflowActionRegistry,
    TaskActions,
    WorkflowEngine,
    WorkflowRunner,
    WorkflowRecovery,
    WorkflowEventHandler,
    WorkflowExecutionHandler,
  ],
  exports: [WorkflowEngine, WorkflowRunner, WorkflowActionRegistry, WorkflowRecovery],
})
export class WorkflowsModule {}
