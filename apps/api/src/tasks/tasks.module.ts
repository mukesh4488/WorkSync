import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { QueueModule } from '../queue/queue.module';
import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';
import { CommentsService } from './comments.service';
import { TaskEventsService } from './task-events.service';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';

@Module({
  imports: [ProjectsModule, QueueModule],
  controllers: [TasksController, AttachmentsController],
  providers: [TasksService, TaskEventsService, CommentsService, AttachmentsService],
  exports: [TasksService, TaskEventsService, CommentsService],
})
export class TasksModule {}
