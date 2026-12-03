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
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  type AddDependencyInput,
  addDependencySchema,
  type CommentBodyInput,
  commentBodySchema,
  type CommentDto,
  type CreateTaskInput,
  createTaskSchema,
  type ListTasksQuery,
  listTasksQuerySchema,
  type MoveTaskInput,
  moveTaskSchema,
  type Paginated,
  Permission,
  type SetAssigneesInput,
  setAssigneesSchema,
  type SetLabelsInput,
  setLabelsSchema,
  type TaskDetailDto,
  type TaskHistoryDto,
  type TaskSummaryDto,
  type UpdateTaskInput,
  updateTaskSchema,
} from '@worksync/shared';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CommentsService } from './comments.service';
import { TasksService } from './tasks.service';

/**
 * Task routes. Creating and changing tasks needs `content:write` (everyone except Viewers).
 * Some routes add finer rules inside the service (for example: only a task's creator or a
 * project manager may delete it). Every lookup is filtered by organization.
 */
@Controller('organizations/:orgId')
@UseGuards(MembershipGuard)
export class TasksController {
  constructor(
    private readonly tasks: TasksService,
    private readonly comments: CommentsService,
  ) {}

  // ------------------------------------------------------------------ lists

  @Get('projects/:projectId/tasks')
  async listInProject(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Query(new ZodValidationPipe(listTasksQuerySchema)) query: ListTasksQuery,
  ): Promise<Paginated<TaskSummaryDto>> {
    return this.tasks.list(ctx, projectId, query);
  }

  /** Across the whole organization: used by "My Tasks" (assignee=me) and search. */
  @Get('tasks')
  async listAll(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(listTasksQuerySchema)) query: ListTasksQuery,
  ): Promise<Paginated<TaskSummaryDto>> {
    return this.tasks.list(ctx, undefined, query);
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Post('projects/:projectId/tasks')
  async create(
    @OrgCtx() ctx: OrgContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body(new ZodValidationPipe(createTaskSchema)) body: CreateTaskInput,
  ): Promise<{ task: TaskDetailDto }> {
    return { task: await this.tasks.create(ctx, projectId, body) };
  }

  // ------------------------------------------------------------- one task

  @Get('tasks/:taskId')
  async get(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
  ): Promise<{ task: TaskDetailDto }> {
    return { task: await this.tasks.getDetail(ctx.organizationId, taskId) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Patch('tasks/:taskId')
  async update(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body(new ZodValidationPipe(updateTaskSchema)) body: UpdateTaskInput,
  ): Promise<{ task: TaskDetailDto }> {
    return { task: await this.tasks.update(ctx, taskId, body) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(200)
  @Post('tasks/:taskId/move')
  async move(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body(new ZodValidationPipe(moveTaskSchema)) body: MoveTaskInput,
  ): Promise<{ task: TaskDetailDto }> {
    return { task: await this.tasks.move(ctx, taskId, body) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(204)
  @Delete('tasks/:taskId')
  async remove(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
  ): Promise<void> {
    await this.tasks.remove(ctx, taskId);
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Put('tasks/:taskId/assignees')
  async setAssignees(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body(new ZodValidationPipe(setAssigneesSchema)) body: SetAssigneesInput,
  ): Promise<{ task: TaskDetailDto }> {
    return { task: await this.tasks.setAssignees(ctx, taskId, body.userIds) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Put('tasks/:taskId/labels')
  async setLabels(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body(new ZodValidationPipe(setLabelsSchema)) body: SetLabelsInput,
  ): Promise<{ task: TaskDetailDto }> {
    return { task: await this.tasks.setLabels(ctx, taskId, body.labelIds) };
  }

  // ------------------------------------------------------------ dependencies

  @RequirePermission(Permission.CONTENT_WRITE)
  @Post('tasks/:taskId/dependencies')
  async addDependency(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body(new ZodValidationPipe(addDependencySchema)) body: AddDependencyInput,
  ): Promise<{ task: TaskDetailDto }> {
    return { task: await this.tasks.addDependency(ctx, taskId, body.dependsOnTaskId) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Delete('tasks/:taskId/dependencies/:dependsOnTaskId')
  async removeDependency(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('dependsOnTaskId', ParseUUIDPipe) dependsOnTaskId: string,
  ): Promise<{ task: TaskDetailDto }> {
    return { task: await this.tasks.removeDependency(ctx, taskId, dependsOnTaskId) };
  }

  // ---------------------------------------------------------------- history

  @Get('tasks/:taskId/history')
  async history(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
  ): Promise<{ history: TaskHistoryDto[] }> {
    return { history: await this.tasks.history(ctx.organizationId, taskId) };
  }

  // --------------------------------------------------------------- comments

  @Get('tasks/:taskId/comments')
  async listComments(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
  ): Promise<{ comments: CommentDto[] }> {
    return { comments: await this.comments.list(ctx.organizationId, taskId) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Post('tasks/:taskId/comments')
  async addComment(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body(new ZodValidationPipe(commentBodySchema)) body: CommentBodyInput,
  ): Promise<{ comment: CommentDto }> {
    return { comment: await this.comments.create(ctx, taskId, body.body) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Patch('tasks/:taskId/comments/:commentId')
  async editComment(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Body(new ZodValidationPipe(commentBodySchema)) body: CommentBodyInput,
  ): Promise<{ comment: CommentDto }> {
    return { comment: await this.comments.update(ctx, taskId, commentId, body.body) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(204)
  @Delete('tasks/:taskId/comments/:commentId')
  async deleteComment(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('commentId', ParseUUIDPipe) commentId: string,
  ): Promise<void> {
    await this.comments.remove(ctx, taskId, commentId);
  }
}
