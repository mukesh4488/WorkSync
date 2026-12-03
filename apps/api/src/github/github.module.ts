import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { QueueModule } from '../queue/queue.module';
import { TasksModule } from '../tasks/tasks.module';
import { GitHubEventHandler } from './github-event-handler';
import { GitHubWebhookController } from './github-webhook.controller';
import { GitHubWebhookService } from './github-webhook.service';
import { GitHubCallbackController, GitHubController } from './github.controller';
import { GitHubClient } from './github-client';
import { GitHubConfig } from './github-config.service';
import { GitHubService } from './github.service';

@Module({
  imports: [QueueModule, TasksModule, ProjectsModule],
  controllers: [GitHubController, GitHubCallbackController, GitHubWebhookController],
  providers: [GitHubConfig, GitHubClient, GitHubService, GitHubWebhookService, GitHubEventHandler],
  exports: [GitHubConfig, GitHubClient],
})
export class GitHubModule {}
