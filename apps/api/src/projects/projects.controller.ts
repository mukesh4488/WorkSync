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
import {
  type ActivityDto,
  type AddProjectMemberInput,
  addProjectMemberSchema,
  type CreateLabelInput,
  createLabelSchema,
  type CreateProjectInput,
  createProjectSchema,
  type DeleteProjectInput,
  deleteProjectSchema,
  type LabelDto,
  type ListProjectsQuery,
  listProjectsQuerySchema,
  type OrgStats,
  type Paginated,
  Permission,
  type ProjectDto,
  type ProjectMemberDto,
  type UpdateLabelInput,
  updateLabelSchema,
  type UpdateProjectInput,
  updateProjectSchema,
} from '@worksync/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { ActivityService } from './activity.service';
import { LabelsService } from './labels.service';
import { ProjectMembersService } from './project-members.service';
import { ProjectsService } from './projects.service';

const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

/** Numbers for the organization dashboard. */
@Controller('organizations/:orgId/stats')
@UseGuards(MembershipGuard)
export class OrgStatsController {
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  async get(@OrgCtx() ctx: OrgContext): Promise<{ stats: OrgStats }> {
    return { stats: await this.projects.orgStats(ctx) };
  }
}

@Controller('organizations/:orgId/projects')
@UseGuards(MembershipGuard)
export class ProjectsController {
  constructor(
    private readonly projects: ProjectsService,
    private readonly members: ProjectMembersService,
    private readonly labels: LabelsService,
    private readonly activity: ActivityService,
  ) {}

  // ----------------------------------------------------------------- projects

  @Get()
  async list(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(listProjectsQuerySchema)) query: ListProjectsQuery,
  ): Promise<{ projects: ProjectDto[] }> {
    return { projects: await this.projects.list(ctx.organizationId, query) };
  }

  @RequirePermission(Permission.PROJECT_MANAGE)
  @Post()
  async create(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(createProjectSchema)) body: CreateProjectInput,
    @Req() req: Request,
  ): Promise<{ project: ProjectDto }> {
    return { project: await this.projects.create(ctx, body, req.ip) };
  }

  @Get(':projectId')
  async get(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
  ): Promise<{ project: ProjectDto }> {
    return { project: await this.projects.get(ctx.organizationId, projectId) };
  }

  @RequirePermission(Permission.PROJECT_MANAGE)
  @Patch(':projectId')
  async update(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body(new ZodValidationPipe(updateProjectSchema)) body: UpdateProjectInput,
  ): Promise<{ project: ProjectDto }> {
    return { project: await this.projects.update(ctx, projectId, body) };
  }

  @RequirePermission(Permission.PROJECT_MANAGE)
  @HttpCode(200)
  @Post(':projectId/archive')
  async archive(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Req() req: Request,
  ): Promise<{ project: ProjectDto }> {
    return { project: await this.projects.setArchived(ctx, projectId, true, req.ip) };
  }

  @RequirePermission(Permission.PROJECT_MANAGE)
  @HttpCode(200)
  @Post(':projectId/unarchive')
  async unarchive(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Req() req: Request,
  ): Promise<{ project: ProjectDto }> {
    return { project: await this.projects.setArchived(ctx, projectId, false, req.ip) };
  }

  @RequirePermission(Permission.PROJECT_MANAGE)
  @HttpCode(204)
  @Delete(':projectId')
  async remove(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body(new ZodValidationPipe(deleteProjectSchema)) body: DeleteProjectInput,
    @Req() req: Request,
  ): Promise<void> {
    await this.projects.remove(ctx, projectId, body, req.ip);
  }

  // ------------------------------------------------------------------ members

  @Get(':projectId/members')
  async listMembers(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
  ): Promise<{ members: ProjectMemberDto[] }> {
    return { members: await this.members.list(ctx.organizationId, projectId) };
  }

  @RequirePermission(Permission.PROJECT_MANAGE)
  @Post(':projectId/members')
  async addMember(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body(new ZodValidationPipe(addProjectMemberSchema)) body: AddProjectMemberInput,
  ): Promise<{ members: ProjectMemberDto[] }> {
    return { members: await this.members.add(ctx, projectId, body.userId) };
  }

  @RequirePermission(Permission.PROJECT_MANAGE)
  @HttpCode(204)
  @Delete(':projectId/members/:userId')
  async removeMember(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
  ): Promise<void> {
    await this.members.remove(ctx, projectId, userId);
  }

  // ------------------------------------------------------------------- labels

  @Get(':projectId/labels')
  async listLabels(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
  ): Promise<{ labels: LabelDto[] }> {
    return { labels: await this.labels.list(ctx.organizationId, projectId) };
  }

  @RequirePermission(Permission.PROJECT_MANAGE)
  @Post(':projectId/labels')
  async createLabel(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body(new ZodValidationPipe(createLabelSchema)) body: CreateLabelInput,
  ): Promise<{ label: LabelDto }> {
    return { label: await this.labels.create(ctx, projectId, body) };
  }

  @RequirePermission(Permission.PROJECT_MANAGE)
  @Patch(':projectId/labels/:labelId')
  async updateLabel(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('labelId', ParseUUIDPipe) labelId: string,
    @Body(new ZodValidationPipe(updateLabelSchema)) body: UpdateLabelInput,
  ): Promise<{ label: LabelDto }> {
    return { label: await this.labels.update(ctx, projectId, labelId, body) };
  }

  @RequirePermission(Permission.PROJECT_MANAGE)
  @HttpCode(204)
  @Delete(':projectId/labels/:labelId')
  async removeLabel(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('labelId', ParseUUIDPipe) labelId: string,
  ): Promise<void> {
    await this.labels.remove(ctx, projectId, labelId);
  }

  // ----------------------------------------------------------------- activity

  @Get(':projectId/activity')
  async listActivity(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Query(new ZodValidationPipe(pageQuerySchema)) query: z.infer<typeof pageQuerySchema>,
  ): Promise<Paginated<ActivityDto>> {
    await this.projects.findOrThrow(ctx.organizationId, projectId); // 404 for other tenants' ids
    return this.activity.listForProject(ctx.organizationId, projectId, query.page, query.limit);
  }
}
