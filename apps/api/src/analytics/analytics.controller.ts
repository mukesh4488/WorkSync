import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  analyticsQuerySchema,
  Permission,
  type AnalyticsQuery,
  type SprintAnalyticsDto,
  type TaskAnalyticsDto,
  type WorkflowAnalyticsDto,
} from '@worksync/shared';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { SprintAnalyticsService } from './sprint-analytics.service';
import { WorkflowAnalyticsService } from './workflow-analytics.service';
import { TaskAnalyticsService } from './task-analytics.service';

/** Read-only numbers for every member of the organization (the same data they can already open). */
@Controller('organizations/:orgId/analytics')
@UseGuards(MembershipGuard)
export class AnalyticsController {
  constructor(
    private readonly taskAnalytics: TaskAnalyticsService,
    private readonly sprintAnalytics: SprintAnalyticsService,
    private readonly workflowAnalytics: WorkflowAnalyticsService,
  ) {}

  @RequirePermission(Permission.CONTENT_READ)
  @Get('tasks')
  tasks(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(analyticsQuerySchema)) query: AnalyticsQuery,
  ): Promise<TaskAnalyticsDto> {
    return this.taskAnalytics.tasks(ctx, query);
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Get('sprints')
  sprints(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(analyticsQuerySchema)) query: AnalyticsQuery,
  ): Promise<SprintAnalyticsDto> {
    return this.sprintAnalytics.sprints(ctx, query);
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Get('workflows')
  workflows(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(analyticsQuerySchema)) query: AnalyticsQuery,
  ): Promise<WorkflowAnalyticsDto> {
    return this.workflowAnalytics.workflows(ctx, query);
  }
}
