import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type Project } from '@worksync/database';
import {
  computeProgress,
  TASK_STATUS_ORDER,
  type CreateProjectInput,
  type DeleteProjectInput,
  type ListProjectsQuery,
  type OrgStats,
  type ProjectDto,
  type ProjectStats,
  type TaskPriority,
  type TaskStatus,
  type UpdateProjectInput,
} from '@worksync/shared';
import { AuditService } from '../common/audit/audit.service';
import type { OrgContext } from '../common/authenticated-request';
import { escapeLike } from '../common/like';
import { StorageService } from '../storage/storage.service';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityService } from './activity.service';
import { fromDateStr, toDateStr, todayDate } from './mappers';

const CLOSED: TaskStatus[] = ['COMPLETED', 'CANCELLED'];
const PRIORITIES: TaskPriority[] = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

/** "Platform Team" -> "PT"; "Billing" -> "BIL". */
export function deriveProjectKey(name: string): string {
  const words = name
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  let key =
    words.length > 1
      ? words
          .map((w) => w[0])
          .join('')
          .slice(0, 4)
      : (words[0] ?? 'PRJ').slice(0, 3);
  if (!/^[A-Z]/.test(key)) key = `P${key}`;
  if (key.length < 2) key = `${key}X`;
  return key;
}

@Injectable()
export class ProjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: ActivityService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
  ) {}

  // ---------------------------------------------------------------- lookups

  /** Every project lookup is filtered by organization, so another tenant's id is "not found". */
  async findOrThrow(organizationId: string, projectId: string): Promise<Project> {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, organizationId },
    });
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }

  /** Archived projects are read-only. */
  assertWritable(project: Pick<Project, 'archivedAt'>): void {
    if (project.archivedAt) {
      throw new ConflictException('This project is archived. Unarchive it to make changes.');
    }
  }

  // ------------------------------------------------------------------ stats

  private emptyByStatus(): Record<TaskStatus, number> {
    return Object.fromEntries(TASK_STATUS_ORDER.map((s) => [s, 0])) as Record<TaskStatus, number>;
  }

  /** Real counts from the database for a set of projects (3 queries, however many projects). */
  private async statsFor(projectIds: string[]): Promise<Map<string, ProjectStats>> {
    const result = new Map<string, ProjectStats>();
    for (const id of projectIds) {
      result.set(id, {
        total: 0,
        open: 0,
        completed: 0,
        overdue: 0,
        byStatus: this.emptyByStatus(),
        byPriority: Object.fromEntries(PRIORITIES.map((p) => [p, 0])) as Record<
          TaskPriority,
          number
        >,
        progress: null,
      });
    }
    if (projectIds.length === 0) return result;

    const [byStatus, byPriority, overdue] = await Promise.all([
      this.prisma.task.groupBy({
        by: ['projectId', 'status'],
        where: { projectId: { in: projectIds } },
        _count: true,
      }),
      this.prisma.task.groupBy({
        by: ['projectId', 'priority'],
        where: { projectId: { in: projectIds } },
        _count: true,
      }),
      this.prisma.task.groupBy({
        by: ['projectId'],
        where: {
          projectId: { in: projectIds },
          dueDate: { lt: todayDate() },
          status: { notIn: CLOSED },
        },
        _count: true,
      }),
    ]);
    for (const row of byStatus) {
      const s = result.get(row.projectId)!;
      s.byStatus[row.status] = row._count;
      s.total += row._count;
    }
    for (const row of byPriority) result.get(row.projectId)!.byPriority[row.priority] = row._count;
    for (const row of overdue) result.get(row.projectId)!.overdue = row._count;
    for (const s of result.values()) {
      s.completed = s.byStatus.COMPLETED;
      s.open = s.total - s.byStatus.COMPLETED - s.byStatus.CANCELLED;
      s.progress = computeProgress(s.byStatus);
    }
    return result;
  }

  private toDto(project: Project, memberCount: number, stats: ProjectStats): ProjectDto {
    return {
      id: project.id,
      workspaceId: project.workspaceId,
      name: project.name,
      key: project.key,
      description: project.description,
      status: project.status,
      startDate: toDateStr(project.startDate),
      dueDate: toDateStr(project.dueDate),
      archivedAt: project.archivedAt?.toISOString() ?? null,
      githubMergeCompletes: project.githubMergeCompletes,
      createdAt: project.createdAt.toISOString(),
      memberCount,
      stats,
    };
  }

  // ------------------------------------------------------------------- read

  async list(organizationId: string, query: ListProjectsQuery): Promise<ProjectDto[]> {
    const where: Prisma.ProjectWhereInput = {
      organizationId,
      ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.includeArchived ? {} : { archivedAt: null }),
      ...(query.q
        ? {
            OR: [
              { name: { contains: escapeLike(query.q), mode: 'insensitive' } },
              { key: { contains: escapeLike(query.q), mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const projects = await this.prisma.project.findMany({
      where,
      orderBy: [{ archivedAt: { sort: 'asc', nulls: 'first' } }, { name: 'asc' }],
      include: { _count: { select: { members: true } } },
    });
    const stats = await this.statsFor(projects.map((p) => p.id));
    return projects.map((p) => this.toDto(p, p._count.members, stats.get(p.id)!));
  }

  async get(organizationId: string, projectId: string): Promise<ProjectDto> {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, organizationId },
      include: { _count: { select: { members: true } } },
    });
    if (!project) throw new NotFoundException('Project not found');
    const stats = await this.statsFor([project.id]);
    return this.toDto(project, project._count.members, stats.get(project.id)!);
  }

  /** Small numbers for the organization dashboard (all real counts). */
  async orgStats(ctx: OrgContext): Promise<OrgStats> {
    const live = { organizationId: ctx.organizationId, project: { archivedAt: null } };
    const [projects, openTasks, overdueTasks, myOpenTasks] = await Promise.all([
      this.prisma.project.count({
        where: { organizationId: ctx.organizationId, archivedAt: null },
      }),
      this.prisma.task.count({ where: { ...live, status: { notIn: CLOSED } } }),
      this.prisma.task.count({
        where: { ...live, dueDate: { lt: todayDate() }, status: { notIn: CLOSED } },
      }),
      this.prisma.task.count({
        where: { ...live, status: { notIn: CLOSED }, assignees: { some: { userId: ctx.userId } } },
      }),
    ]);
    return { projects, openTasks, overdueTasks, myOpenTasks };
  }

  // ------------------------------------------------------------------ write

  async create(ctx: OrgContext, input: CreateProjectInput, ip?: string): Promise<ProjectDto> {
    const workspace = await this.prisma.workspace.findFirst({
      where: { id: input.workspaceId, organizationId: ctx.organizationId },
    });
    if (!workspace) throw new BadRequestException('Workspace not found in this organization');

    const explicitKey = input.key !== undefined;
    let key = input.key ?? deriveProjectKey(input.name);
    const taken = new Set(
      (
        await this.prisma.project.findMany({
          where: { workspaceId: workspace.id },
          select: { key: true },
        })
      ).map((p) => p.key),
    );
    if (taken.has(key)) {
      if (explicitKey)
        throw new ConflictException(`The key "${key}" is already used in this workspace`);
      const base = key;
      for (let i = 2; taken.has(key); i++) key = `${base}${i}`.slice(0, 10);
    }

    try {
      const project = await this.prisma.$transaction(async (tx) => {
        const created = await tx.project.create({
          data: {
            organizationId: ctx.organizationId,
            workspaceId: workspace.id,
            name: input.name,
            key,
            description: input.description || null,
            status: input.status ?? 'PLANNING',
            startDate: fromDateStr(input.startDate) ?? null,
            dueDate: fromDateStr(input.dueDate) ?? null,
            createdById: ctx.userId,
          },
        });
        await tx.projectMember.create({ data: { projectId: created.id, userId: ctx.userId } });
        await this.activity.record(
          {
            organizationId: ctx.organizationId,
            projectId: created.id,
            actorId: ctx.userId,
            type: 'project.created',
            entityType: 'project',
            entityId: created.id,
            metadata: { name: created.name },
          },
          tx,
        );
        return created;
      });
      void ip;
      return this.get(ctx.organizationId, project.id);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(`The key "${key}" is already used in this workspace`);
      }
      throw error;
    }
  }

  async update(ctx: OrgContext, projectId: string, input: UpdateProjectInput): Promise<ProjectDto> {
    const project = await this.findOrThrow(ctx.organizationId, projectId);
    this.assertWritable(project);

    // The date rule must hold for the values AFTER the change, not just the ones sent.
    const startDate =
      input.startDate !== undefined ? input.startDate : toDateStr(project.startDate);
    const dueDate = input.dueDate !== undefined ? input.dueDate : toDateStr(project.dueDate);
    if (startDate && dueDate && dueDate < startDate) {
      throw new BadRequestException({
        message: 'Validation failed',
        details: [{ field: 'dueDate', message: 'Due date must be on or after the start date' }],
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.project.update({
        where: { id: projectId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description || null } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.startDate !== undefined ? { startDate: fromDateStr(input.startDate) } : {}),
          ...(input.dueDate !== undefined ? { dueDate: fromDateStr(input.dueDate) } : {}),
          ...(input.githubMergeCompletes !== undefined
            ? { githubMergeCompletes: input.githubMergeCompletes }
            : {}),
        },
      });
      await this.activity.record(
        {
          organizationId: ctx.organizationId,
          projectId,
          actorId: ctx.userId,
          type: 'project.updated',
          entityType: 'project',
          entityId: projectId,
          metadata: {
            fields: Object.keys(input),
            ...(input.githubMergeCompletes !== undefined
              ? { githubMergeCompletes: input.githubMergeCompletes }
              : {}),
          },
        },
        tx,
      );
    });
    return this.get(ctx.organizationId, projectId);
  }

  async setArchived(
    ctx: OrgContext,
    projectId: string,
    archived: boolean,
    ip?: string,
  ): Promise<ProjectDto> {
    const project = await this.findOrThrow(ctx.organizationId, projectId);
    if (archived === Boolean(project.archivedAt)) {
      throw new ConflictException(
        archived ? 'The project is already archived' : 'The project is not archived',
      );
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.project.update({
        where: { id: projectId },
        data: { archivedAt: archived ? new Date() : null },
      });
      await this.activity.record(
        {
          organizationId: ctx.organizationId,
          projectId,
          actorId: ctx.userId,
          type: archived ? 'project.archived' : 'project.unarchived',
          entityType: 'project',
          entityId: projectId,
        },
        tx,
      );
    });
    await this.audit.record({
      action: archived ? 'project.archived' : 'project.unarchived',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'project',
      targetId: projectId,
      ip,
    });
    return this.get(ctx.organizationId, projectId);
  }

  /** Permanent. The project must be archived first and its name retyped exactly. */
  async remove(
    ctx: OrgContext,
    projectId: string,
    input: DeleteProjectInput,
    ip?: string,
  ): Promise<void> {
    const project = await this.findOrThrow(ctx.organizationId, projectId);
    if (!project.archivedAt) {
      throw new ConflictException('Archive the project before deleting it');
    }
    if (input.confirmName.trim() !== project.name) {
      throw new BadRequestException({
        message: 'Validation failed',
        details: [{ field: 'confirmName', message: 'The name does not match' }],
      });
    }
    const taskCount = await this.prisma.task.count({ where: { projectId } });
    // The database rows vanish with the cascade; remember the stored files so they can be removed too.
    const storedFiles = await this.prisma.attachment.findMany({
      where: { task: { projectId } },
      select: { storageKey: true },
    });
    await this.prisma.project.delete({ where: { id: projectId } });
    await this.storage.deleteMany(storedFiles.map((f) => f.storageKey));
    await this.audit.record({
      action: 'project.deleted',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'project',
      targetId: projectId,
      ip,
      metadata: { name: project.name, key: project.key, tasksDeleted: taskCount },
    });
  }
}
