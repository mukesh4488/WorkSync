import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';
import { TaskAnalyticsService } from './task-analytics.service';

@Module({
  controllers: [AnalyticsController],
  providers: [TaskAnalyticsService],
})
export class AnalyticsModule {}
