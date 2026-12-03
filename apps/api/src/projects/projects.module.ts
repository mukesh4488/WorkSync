import { Module } from '@nestjs/common';
import { ActivityService } from './activity.service';
import { LabelsService } from './labels.service';
import { ProjectMembersService } from './project-members.service';
import { OrgStatsController, ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

@Module({
  controllers: [ProjectsController, OrgStatsController],
  providers: [ProjectsService, ProjectMembersService, LabelsService, ActivityService],
  exports: [ProjectsService, ActivityService],
})
export class ProjectsModule {}
