import { Module } from '@nestjs/common';
import { SprintsController } from './sprints.controller';
import { SprintPlanningService } from './sprint-planning.service';
import { SprintCompletionService } from './sprint-completion.service';
import { SprintReportingService } from './sprint-reporting.service';
import { SprintsService } from './sprints.service';

@Module({
  controllers: [SprintsController],
  providers: [
    SprintsService,
    SprintPlanningService,
    SprintReportingService,
    SprintCompletionService,
  ],
  exports: [SprintsService],
})
export class SprintsModule {}
