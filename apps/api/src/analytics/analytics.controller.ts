import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  analyticsQuerySchema,
  Permission,
  type AnalyticsQuery,
  type TaskAnalyticsDto,
} from '@worksync/shared';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { TaskAnalyticsService } from './task-analytics.service';

/** Read-only numbers for every member of the organization (the same data they can already open). */
@Controller('organizations/:orgId/analytics')
@UseGuards(MembershipGuard)
export class AnalyticsController {
  constructor(private readonly taskAnalytics: TaskAnalyticsService) {}

  @RequirePermission(Permission.CONTENT_READ)
  @Get('tasks')
  tasks(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(analyticsQuerySchema)) query: AnalyticsQuery,
  ): Promise<TaskAnalyticsDto> {
    return this.taskAnalytics.tasks(ctx, query);
  }
}
