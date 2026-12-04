import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { WorkflowEngine } from './workflow-engine.service';
import { WorkflowEventHandler, WorkflowExecutionAcknowledger } from './workflow-event-handler';

@Module({
  imports: [QueueModule],
  providers: [WorkflowEngine, WorkflowEventHandler, WorkflowExecutionAcknowledger],
  exports: [WorkflowEngine],
})
export class WorkflowsModule {}
