import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { TaskEventAcknowledger } from './task-event-handler';

@Module({
  imports: [QueueModule],
  providers: [TaskEventAcknowledger],
})
export class WorkflowsModule {}
