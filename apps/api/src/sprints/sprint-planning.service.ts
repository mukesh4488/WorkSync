import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { SPRINT_MAX_TASKS, sprintRules, type SprintDto, type SprintStatus } from '@worksync/shared';
import { AuditService } from '../common/audit/audit.service';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { isUniqueViolation, SprintsService } from './sprints.service';

/**
 * Which tasks are in a sprint. A sprint only LINKS to tasks (it never copies them) and adding a
 * task never changes its status. The database refuses subtasks, tasks of another workspace and
 * a second open sprint for one task; the checks here give people a clear message first.
 */
@Injectable()
export class SprintPlanningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sprints: SprintsService,
  ) {}

  private async editable(ctx: OrgContext, sprintId: string) {
    const sprint = await this.sprints.findOrThrow(ctx.organizationId, sprintId);
    if (!sprintRules.canChangeTasks(sprint.status as SprintStatus)) {
      throw new ConflictException('A completed sprint can no longer be changed');
    }
    return sprint;
  }

  async addTasks(
    ctx: OrgContext,
    sprintId: string,
    taskIds: string[],
    ip?: string,
  ): Promise<{ sprint: SprintDto; added: number }> {
    const sprint = await this.editable(ctx, sprintId);
    const ids = [...new Set(taskIds)];

    const tasks = await this.prisma.task.findMany({
      where: {
        id: { in: ids },
        organizationId: ctx.organizationId,
        parentTaskId: null,
        project: { workspaceId: sprint.workspaceId, archivedAt: null },
      },
      select: {
        id: true,
        title: true,
        number: true,
        status: true,
        estimate: true,
        project: { select: { key: true } },
        sprintTasks: {
          where: { isOpen: true },
          select: { sprintId: true, sprint: { select: { name: true } } },
        },
      },
    });
    if (tasks.length !== ids.length) {
      throw new BadRequestException(
        'Some tasks were not found in this sprint’s workspace. Subtasks and tasks of archived projects cannot be planned.',
      );
    }
    const elsewhere = tasks.find((t) => t.sprintTasks.some((s) => s.sprintId !== sprintId));
    if (elsewhere) {
      const name = elsewhere.sprintTasks[0]!.sprint.name;
      throw new ConflictException(
        `${elsewhere.project.key}-${elsewhere.number} is already in the open sprint “${name}”. Remove it there first.`,
      );
    }
    const fresh = tasks.filter((t) => t.sprintTasks.length === 0);
    if (fresh.length === 0)
      return { sprint: await this.sprints.dtoOf(ctx.organizationId, sprintId), added: 0 };

    try {
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.sprintTask.count({ where: { sprintId, isOpen: true } });
        if (current + fresh.length > SPRINT_MAX_TASKS) {
          throw new ConflictException(`A sprint can hold at most ${SPRINT_MAX_TASKS} tasks`);
        }
        await tx.sprintTask.createMany({
          data: fresh.map((t) => ({
            sprintId,
            taskId: t.id,
            organizationId: ctx.organizationId,
            addedById: ctx.userId,
          })),
        });
        await tx.sprintEvent.createMany({
          data: fresh.map((t) => ({
            organizationId: ctx.organizationId,
            sprintId,
            type: 'TASK_ADDED' as const,
            taskId: t.id,
            actorId: ctx.userId,
            metadata: {
              key: `${t.project.key}-${t.number}`,
              title: t.title,
              status: t.status,
              estimate: t.estimate,
            },
          })),
        });
      });
    } catch (error) {
      // Someone else put the same task into another sprint a moment ago.
      if (isUniqueViolation(error)) {
        throw new ConflictException('One of these tasks was just added to another sprint');
      }
      throw error;
    }
    await this.audit.record({
      action: 'sprint.tasks_added',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'sprint',
      targetId: sprintId,
      ip,
      metadata: { count: fresh.length },
    });
    return { sprint: await this.sprints.dtoOf(ctx.organizationId, sprintId), added: fresh.length };
  }

  async removeTask(
    ctx: OrgContext,
    sprintId: string,
    taskId: string,
    ip?: string,
  ): Promise<SprintDto> {
    await this.editable(ctx, sprintId);
    await this.prisma.$transaction(async (tx) => {
      const task = await tx.task.findFirst({
        where: { id: taskId, organizationId: ctx.organizationId },
        select: {
          title: true,
          number: true,
          status: true,
          estimate: true,
          project: { select: { key: true } },
        },
      });
      const removed = await tx.sprintTask.deleteMany({
        where: { sprintId, taskId, organizationId: ctx.organizationId, isOpen: true },
      });
      if (removed.count === 0 || !task)
        throw new NotFoundException('That task is not in this sprint');
      await tx.sprintEvent.create({
        data: {
          organizationId: ctx.organizationId,
          sprintId,
          type: 'TASK_REMOVED',
          taskId,
          actorId: ctx.userId,
          metadata: {
            key: `${task.project.key}-${task.number}`,
            title: task.title,
            status: task.status,
            estimate: task.estimate,
          },
        },
      });
    });
    await this.audit.record({
      action: 'sprint.task_removed',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'sprint',
      targetId: sprintId,
      ip,
      metadata: { taskId },
    });
    return this.sprints.dtoOf(ctx.organizationId, sprintId);
  }
}
