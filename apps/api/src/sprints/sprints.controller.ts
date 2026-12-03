import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  addSprintTasksSchema,
  completeSprintSchema,
  type CompleteSprintInput,
  type SprintEventDto,
  type SprintReport,
  type SprintStatsDto,
  type VelocityPoint,
  createSprintSchema,
  type AddSprintTasksInput,
  listSprintsQuerySchema,
  Permission,
  updateSprintSchema,
  type CreateSprintInput,
  type ListSprintsQuery,
  type SprintDto,
  type UpdateSprintInput,
} from '@worksync/shared';
import { z } from 'zod';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { SprintCompletionService } from './sprint-completion.service';
import { SprintReportingService } from './sprint-reporting.service';
import { SprintPlanningService } from './sprint-planning.service';
import { SprintsService } from './sprints.service';

/**
 * Anyone who can read the organization can read its sprints; changing them needs `sprint:manage`
 * (Project Manager, Admin, Owner). The permission check runs before the lookup, so a Developer or
 * Viewer gets 403 on every write route; outsiders of the organization get 404.
 */
const velocityQuerySchema = z.object({ workspaceId: z.uuid().optional() });
type VelocityQuery = z.infer<typeof velocityQuerySchema>;

@Controller('organizations/:orgId/sprints')
@UseGuards(MembershipGuard)
export class SprintsController {
  constructor(
    private readonly sprints: SprintsService,
    private readonly planning: SprintPlanningService,
    private readonly reporting: SprintReportingService,
    private readonly completion: SprintCompletionService,
  ) {}

  @Get()
  async list(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(listSprintsQuerySchema)) query: ListSprintsQuery,
  ): Promise<{ sprints: SprintDto[] }> {
    return { sprints: await this.sprints.list(ctx, query) };
  }

  @Get('velocity')
  async velocity(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(velocityQuerySchema)) query: VelocityQuery,
  ): Promise<{ velocity: VelocityPoint[] }> {
    return { velocity: await this.reporting.velocity(ctx, query.workspaceId) };
  }

  @Get(':sprintId')
  async get(
    @OrgCtx() ctx: OrgContext,
    @Param('sprintId', ParseUUIDPipe) sprintId: string,
  ): Promise<{ sprint: SprintDto }> {
    return { sprint: await this.sprints.get(ctx, sprintId) };
  }

  @RequirePermission(Permission.SPRINT_MANAGE)
  @Post()
  async create(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(createSprintSchema)) body: CreateSprintInput,
    @Req() req: Request,
  ): Promise<{ sprint: SprintDto }> {
    return { sprint: await this.sprints.create(ctx, body, req.ip) };
  }

  @RequirePermission(Permission.SPRINT_MANAGE)
  @Patch(':sprintId')
  async update(
    @OrgCtx() ctx: OrgContext,
    @Param('sprintId', ParseUUIDPipe) sprintId: string,
    @Body(new ZodValidationPipe(updateSprintSchema)) body: UpdateSprintInput,
    @Req() req: Request,
  ): Promise<{ sprint: SprintDto }> {
    return { sprint: await this.sprints.update(ctx, sprintId, body, req.ip) };
  }

  @RequirePermission(Permission.SPRINT_MANAGE)
  @HttpCode(204)
  @Delete(':sprintId')
  async remove(
    @OrgCtx() ctx: OrgContext,
    @Param('sprintId', ParseUUIDPipe) sprintId: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.sprints.remove(ctx, sprintId, req.ip);
  }

  @RequirePermission(Permission.SPRINT_MANAGE)
  @HttpCode(200)
  @Post(':sprintId/start')
  async start(
    @OrgCtx() ctx: OrgContext,
    @Param('sprintId', ParseUUIDPipe) sprintId: string,
    @Req() req: Request,
  ): Promise<{ sprint: SprintDto }> {
    return { sprint: await this.sprints.start(ctx, sprintId, req.ip) };
  }

  @RequirePermission(Permission.SPRINT_MANAGE)
  @HttpCode(200)
  @Post(':sprintId/tasks')
  async addTasks(
    @OrgCtx() ctx: OrgContext,
    @Param('sprintId', ParseUUIDPipe) sprintId: string,
    @Body(new ZodValidationPipe(addSprintTasksSchema)) body: AddSprintTasksInput,
    @Req() req: Request,
  ): Promise<{ sprint: SprintDto; added: number }> {
    return this.planning.addTasks(ctx, sprintId, body.taskIds, req.ip);
  }

  @RequirePermission(Permission.SPRINT_MANAGE)
  @Delete(':sprintId/tasks/:taskId')
  async removeTask(
    @OrgCtx() ctx: OrgContext,
    @Param('sprintId', ParseUUIDPipe) sprintId: string,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Req() req: Request,
  ): Promise<{ sprint: SprintDto }> {
    return { sprint: await this.planning.removeTask(ctx, sprintId, taskId, req.ip) };
  }

  @RequirePermission(Permission.SPRINT_MANAGE)
  @HttpCode(200)
  @Post(':sprintId/complete')
  async complete(
    @OrgCtx() ctx: OrgContext,
    @Param('sprintId', ParseUUIDPipe) sprintId: string,
    @Body(new ZodValidationPipe(completeSprintSchema)) body: CompleteSprintInput,
    @Req() req: Request,
  ): Promise<{ sprint: SprintDto }> {
    return { sprint: await this.completion.complete(ctx, sprintId, body.carryOverTo, req.ip) };
  }

  @Get(':sprintId/stats')
  async stats(
    @OrgCtx() ctx: OrgContext,
    @Param('sprintId', ParseUUIDPipe) sprintId: string,
  ): Promise<{ stats: SprintStatsDto }> {
    return { stats: await this.reporting.stats(ctx, sprintId) };
  }

  @Get(':sprintId/report')
  async report(
    @OrgCtx() ctx: OrgContext,
    @Param('sprintId', ParseUUIDPipe) sprintId: string,
  ): Promise<{ report: SprintReport }> {
    return { report: await this.reporting.report(ctx, sprintId) };
  }

  @Get(':sprintId/history')
  async history(
    @OrgCtx() ctx: OrgContext,
    @Param('sprintId', ParseUUIDPipe) sprintId: string,
  ): Promise<{ events: SprintEventDto[] }> {
    return { events: await this.reporting.history(ctx, sprintId) };
  }
}
