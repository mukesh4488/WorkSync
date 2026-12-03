import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';
import { CommentsService } from './comments.service';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';

@Module({
  imports: [ProjectsModule],
  controllers: [TasksController, AttachmentsController],
  providers: [TasksService, CommentsService, AttachmentsService],
  exports: [TasksService],
})
export class TasksModule {}
