import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { TasksModule } from '../tasks/tasks.module';
import { WorkflowActionRegistry } from './action-registry';
import { TaskActions } from './task-actions';
import { WorkflowEngine } from './workflow-engine.service';
import { WorkflowEventHandler, WorkflowExecutionHandler } from './workflow-event-handler';
import { WorkflowRecovery } from './workflow-recovery.service';
import { WorkflowRunner } from './workflow-runner.service';

@Module({
  imports: [QueueModule, TasksModule],
  providers: [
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
