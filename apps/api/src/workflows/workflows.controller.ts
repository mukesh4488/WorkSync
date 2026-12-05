import {
  Body,
  Controller,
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
  createWorkflowSchema,
  dryRunWorkflowSchema,
  listExecutionsQuerySchema,
  listWorkflowsQuerySchema,
  Permission,
  updateWorkflowSchema,
  type CreateWorkflowInput,
  type DryRunResultDto,
  type DryRunWorkflowInput,
  type ListExecutionsQuery,
  type ListWorkflowsQuery,
  type UpdateWorkflowInput,
  type WorkflowDto,
  type WorkflowExecutionDetailDto,
  type WorkflowExecutionDto,
} from '@worksync/shared';
import type { Request } from 'express';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { WorkflowDryRun } from './workflow-dry-run.service';
import { WorkflowsService } from './workflows.service';

/**
 * Reading workflows and their history is open to every member of the organization (it holds only
 * ids and rules, never secrets). Changing anything, retrying and trying a dry run need
 * `workflow:manage` (Owner and Admin).
 */
@Controller('organizations/:orgId/workflows')
@UseGuards(MembershipGuard)
export class WorkflowsController {
  constructor(
    private readonly workflows: WorkflowsService,
    private readonly dryRun: WorkflowDryRun,
  ) {}

  @RequirePermission(Permission.CONTENT_READ)
  @Get()
  list(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(listWorkflowsQuerySchema)) query: ListWorkflowsQuery,
  ): Promise<{ workflows: WorkflowDto[]; nextCursor: string | null }> {
    return this.workflows.list(ctx, query);
  }

  @RequirePermission(Permission.WORKFLOW_MANAGE)
  @Post()
  async create(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(createWorkflowSchema)) body: CreateWorkflowInput,
    @Req() req: Request,
  ): Promise<{ workflow: WorkflowDto }> {
    return { workflow: await this.workflows.create(ctx, body, req.ip) };
  }

  @RequirePermission(Permission.WORKFLOW_MANAGE)
  @HttpCode(200)
  @Post('dry-run')
  dryRunWorkflow(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(dryRunWorkflowSchema)) body: DryRunWorkflowInput,
  ): Promise<DryRunResultDto> {
    return this.dryRun.run(ctx, body);
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Get(':id')
  async get(
    @OrgCtx() ctx: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ workflow: WorkflowDto }> {
    return { workflow: await this.workflows.get(ctx, id) };
  }

  @RequirePermission(Permission.WORKFLOW_MANAGE)
  @Patch(':id')
  async update(
    @OrgCtx() ctx: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateWorkflowSchema)) body: UpdateWorkflowInput,
    @Req() req: Request,
  ): Promise<{ workflow: WorkflowDto }> {
    return { workflow: await this.workflows.update(ctx, id, body, req.ip) };
  }

  @RequirePermission(Permission.WORKFLOW_MANAGE)
  @HttpCode(200)
  @Post(':id/enable')
  async enable(
    @OrgCtx() ctx: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<{ workflow: WorkflowDto }> {
    return { workflow: await this.workflows.update(ctx, id, { enabled: true }, req.ip) };
  }

  @RequirePermission(Permission.WORKFLOW_MANAGE)
  @HttpCode(200)
  @Post(':id/disable')
  async disable(
    @OrgCtx() ctx: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<{ workflow: WorkflowDto }> {
    return { workflow: await this.workflows.update(ctx, id, { enabled: false }, req.ip) };
  }

  @RequirePermission(Permission.WORKFLOW_MANAGE)
  @HttpCode(200)
  @Post(':id/archive')
  async archive(
    @OrgCtx() ctx: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<{ workflow: WorkflowDto }> {
    return { workflow: await this.workflows.archive(ctx, id, req.ip) };
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Get(':id/executions')
  listExecutions(
    @OrgCtx() ctx: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodValidationPipe(listExecutionsQuerySchema)) query: ListExecutionsQuery,
  ): Promise<{ executions: WorkflowExecutionDto[]; nextCursor: string | null }> {
    return this.workflows.listExecutions(ctx, id, query);
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Get(':id/executions/:executionId')
  getExecution(
    @OrgCtx() ctx: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
  ): Promise<WorkflowExecutionDetailDto> {
    return this.workflows.getExecution(ctx, id, executionId);
  }

  @RequirePermission(Permission.WORKFLOW_MANAGE)
  @HttpCode(200)
  @Post(':id/executions/:executionId/retry')
  async retry(
    @OrgCtx() ctx: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @Req() req: Request,
  ): Promise<{ execution: WorkflowExecutionDto }> {
    return { execution: await this.workflows.retry(ctx, id, executionId, req.ip) };
  }
}
