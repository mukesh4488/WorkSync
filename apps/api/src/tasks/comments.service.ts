import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { CommentDto } from '@worksync/shared';
import { Permission, roleHasPermission } from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityService } from '../projects/activity.service';
import { toUserRef, userRefSelect } from '../projects/mappers';
import { ProjectsService } from '../projects/projects.service';

@Injectable()
export class CommentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly projects: ProjectsService,
    private readonly activity: ActivityService,
  ) {}

  private toDto(c: {
    id: string;
    taskId: string;
    body: string;
    createdAt: Date;
    editedAt: Date | null;
    author: { id: string; name: string; email: string; avatarUrl: string | null };
  }): CommentDto {
    return {
      id: c.id,
      taskId: c.taskId,
      author: toUserRef(c.author),
      body: c.body,
      createdAt: c.createdAt.toISOString(),
      editedAt: c.editedAt?.toISOString() ?? null,
    };
  }

  private async findTask(organizationId: string, taskId: string) {
    const task = await this.prisma.task.findFirst({
      where: { id: taskId, organizationId },
      include: { project: { select: { key: true, archivedAt: true } } },
    });
    if (!task) throw new NotFoundException('Task not found');
    return task;
  }

  async list(organizationId: string, taskId: string): Promise<CommentDto[]> {
    await this.findTask(organizationId, taskId);
    const rows = await this.prisma.taskComment.findMany({
      where: { taskId, organizationId },
      orderBy: { createdAt: 'asc' },
      include: { author: { select: userRefSelect } },
    });
    return rows.map((c) => this.toDto(c));
  }

  async create(ctx: OrgContext, taskId: string, body: string): Promise<CommentDto> {
    const task = await this.findTask(ctx.organizationId, taskId);
    this.projects.assertWritable(task.project);
    const comment = await this.prisma.$transaction(async (tx) => {
      const created = await tx.taskComment.create({
        data: { organizationId: ctx.organizationId, taskId, authorId: ctx.userId, body },
        include: { author: { select: userRefSelect } },
      });
      await this.activity.record(
        {
          organizationId: ctx.organizationId,
          projectId: task.projectId,
          actorId: ctx.userId,
          type: 'comment.added',
          entityType: 'task',
          entityId: taskId,
          metadata: { key: `${task.project.key}-${task.number}`, title: task.title },
        },
        tx,
      );
      return created;
    });
    return this.toDto(comment);
  }

  private async findComment(ctx: OrgContext, taskId: string, commentId: string) {
    const task = await this.findTask(ctx.organizationId, taskId);
    const comment = await this.prisma.taskComment.findFirst({
      where: { id: commentId, taskId, organizationId: ctx.organizationId },
    });
    if (!comment) throw new NotFoundException('Comment not found');
    return { task, comment };
  }

  /** Only the author may edit their comment. */
  async update(
    ctx: OrgContext,
    taskId: string,
    commentId: string,
    body: string,
  ): Promise<CommentDto> {
    const { task, comment } = await this.findComment(ctx, taskId, commentId);
    this.projects.assertWritable(task.project);
    if (comment.authorId !== ctx.userId)
      throw new ForbiddenException('You can only edit your own comments');
    const updated = await this.prisma.taskComment.update({
      where: { id: commentId },
      data: { body, editedAt: new Date() },
      include: { author: { select: userRefSelect } },
    });
    return this.toDto(updated);
  }

  /** The author, or a project manager (and up) moderating the discussion. */
  async remove(ctx: OrgContext, taskId: string, commentId: string): Promise<void> {
    const { task, comment } = await this.findComment(ctx, taskId, commentId);
    this.projects.assertWritable(task.project);
    if (
      comment.authorId !== ctx.userId &&
      !roleHasPermission(ctx.role, Permission.PROJECT_MANAGE)
    ) {
      throw new ForbiddenException('You can only delete your own comments');
    }
    await this.prisma.taskComment.delete({ where: { id: commentId } });
  }
}
