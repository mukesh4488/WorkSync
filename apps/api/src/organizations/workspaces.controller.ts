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
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CreateWorkspaceInput,
  createWorkspaceSchema,
  Permission,
  UpdateWorkspaceInput,
  updateWorkspaceSchema,
  WorkspaceDto,
} from '@worksync/shared';
import type { Request } from 'express';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { WorkspacesService } from './workspaces.service';

@Controller('organizations/:orgId/workspaces')
@UseGuards(MembershipGuard)
export class WorkspacesController {
  constructor(private readonly workspaces: WorkspacesService) {}

  @Get()
  async list(@OrgCtx() ctx: OrgContext): Promise<{ workspaces: WorkspaceDto[] }> {
    return { workspaces: await this.workspaces.list(ctx.organizationId) };
  }

  @Get(':workspaceId')
  async get(
    @OrgCtx() ctx: OrgContext,
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
  ): Promise<{ workspace: WorkspaceDto }> {
    return { workspace: await this.workspaces.get(ctx.organizationId, workspaceId) };
  }

  @RequirePermission(Permission.WORKSPACE_MANAGE)
  @Post()
  async create(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(createWorkspaceSchema)) body: CreateWorkspaceInput,
    @Req() req: Request,
  ): Promise<{ workspace: WorkspaceDto }> {
    return { workspace: await this.workspaces.create(ctx, body, req.ip) };
  }

  @RequirePermission(Permission.WORKSPACE_MANAGE)
  @Patch(':workspaceId')
  async update(
    @OrgCtx() ctx: OrgContext,
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body(new ZodValidationPipe(updateWorkspaceSchema)) body: UpdateWorkspaceInput,
    @Req() req: Request,
  ): Promise<{ workspace: WorkspaceDto }> {
    return { workspace: await this.workspaces.update(ctx, workspaceId, body, req.ip) };
  }

  @RequirePermission(Permission.WORKSPACE_MANAGE)
  @HttpCode(204)
  @Delete(':workspaceId')
  async remove(
    @OrgCtx() ctx: OrgContext,
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.workspaces.remove(ctx, workspaceId, req.ip);
  }
}
