import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';
import { SprintAnalyticsService } from './sprint-analytics.service';
import { WorkflowAnalyticsService } from './workflow-analytics.service';
import { TaskAnalyticsService } from './task-analytics.service';

@Module({
  controllers: [AnalyticsController],
  providers: [TaskAnalyticsService, SprintAnalyticsService, WorkflowAnalyticsService],
})
export class AnalyticsModule {}
