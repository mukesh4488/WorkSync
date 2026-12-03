import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@worksync/database';
import {
  canTransitionSprint,
  computeProgress,
  SPRINT_MAX_DAYS,
  sprintDayCount,
  sprintNameKey,
  sprintRules,
  TASK_STATUS_ORDER,
  type CreateSprintInput,
  type ListSprintsQuery,
  type SprintDto,
  type SprintReport,
  type SprintStatus,
  type TaskStatus,
  type UpdateSprintInput,
} from '@worksync/shared';
import { AuditService } from '../common/audit/audit.service';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { toDateStr, toUserRef, userRefSelect } from '../projects/mappers';

const sprintInclude = { createdBy: { select: userRefSelect } } satisfies Prisma.SprintInclude;
export type SprintRow = Prisma.SprintGetPayload<{ include: typeof sprintInclude }>;

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

const emptyByStatus = () =>
  Object.fromEntries(TASK_STATUS_ORDER.map((s) => [s, 0])) as Record<TaskStatus, number>;

/**
 * Sprints themselves: create, read, change, delete, start. Every lookup includes the caller's
 * organization, so another tenant's sprint is simply "not found". Which tasks are in a sprint,
 * and completing it, are in their own services (see ADR-029).
 */
@Injectable()
export class SprintsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The one way to load a sprint: together with the organization. */
  async findOrThrow(organizationId: string, sprintId: string): Promise<SprintRow> {
    const row = await this.prisma.sprint.findFirst({
      where: { id: sprintId, organizationId },
      include: sprintInclude,
    });
    if (!row) throw new NotFoundException('Sprint not found');
    return row;
  }

  /**
   * Task counts for a page of sprints. Running and planned sprints are counted from the real
   * tasks (so they are always current); a completed sprint is read from its frozen report.
   */
  private async countsFor(
    rows: SprintRow[],
  ): Promise<Map<string, { total: number; completed: number; progress: number | null }>> {
    const result = new Map<string, { total: number; completed: number; progress: number | null }>();
    const live = rows.filter((r) => r.status !== 'COMPLETED').map((r) => r.id);
    if (live.length) {
      const links = await this.prisma.sprintTask.findMany({
        where: { sprintId: { in: live }, isOpen: true },
        select: { sprintId: true, task: { select: { status: true } } },
      });
      const by = new Map<string, Record<TaskStatus, number>>();
      for (const l of links) {
        const counts = by.get(l.sprintId) ?? emptyByStatus();
        counts[l.task.status] += 1;
        by.set(l.sprintId, counts);
      }
      for (const id of live) {
        const c = by.get(id) ?? emptyByStatus();
        const total = Object.values(c).reduce((a, b) => a + b, 0);
        result.set(id, { total, completed: c.COMPLETED, progress: computeProgress(c) });
      }
    }
    for (const row of rows.filter((r) => r.status === 'COMPLETED')) {
      const report = row.report as SprintReport | null;
      const tasks = report?.tasks ?? [];
      const c = emptyByStatus();
      for (const t of tasks) c[t.status] += 1;
      result.set(row.id, {
        total: tasks.length,
        completed: tasks.filter((t) => t.outcome === 'DONE').length,
        progress: computeProgress(c),
      });
    }
    return result;
  }

  async toDtos(rows: SprintRow[]): Promise<SprintDto[]> {
    const counts = await this.countsFor(rows);
    return rows.map((row) => {
      const c = counts.get(row.id) ?? { total: 0, completed: 0, progress: null };
      return {
        id: row.id,
        workspaceId: row.workspaceId,
        name: row.name,
        goal: row.goal,
        startDate: toDateStr(row.startDate)!,
        endDate: toDateStr(row.endDate)!,
        status: row.status,
        startedAt: row.startedAt?.toISOString() ?? null,
        completedAt: row.completedAt?.toISOString() ?? null,
        createdBy: toUserRef(row.createdBy),
        createdAt: row.createdAt.toISOString(),
        taskCount: c.total,
        completedCount: c.completed,
        progress: c.progress,
      };
    });
  }

  async dtoOf(organizationId: string, sprintId: string): Promise<SprintDto> {
    return (await this.toDtos([await this.findOrThrow(organizationId, sprintId)]))[0]!;
  }

  async list(ctx: OrgContext, query: ListSprintsQuery): Promise<SprintDto[]> {
    const rows = await this.prisma.sprint.findMany({
      where: {
        organizationId: ctx.organizationId,
        ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
        ...(query.status ? { status: query.status } : {}),
      },
      include: sprintInclude,
      orderBy: [{ startDate: 'desc' }, { id: 'desc' }],
      take: 200,
    });
    return this.toDtos(rows);
  }

  async get(ctx: OrgContext, sprintId: string): Promise<SprintDto> {
    return this.dtoOf(ctx.organizationId, sprintId);
  }

  // ------------------------------------------------------------------ changing

  async create(ctx: OrgContext, input: CreateSprintInput, ip?: string): Promise<SprintDto> {
    const workspace = await this.prisma.workspace.findFirst({
      where: { id: input.workspaceId, organizationId: ctx.organizationId },
      select: { id: true },
    });
    if (!workspace) throw new BadRequestException('Workspace not found');
    let id: string;
    try {
      id = await this.prisma.$transaction(async (tx) => {
        const row = await tx.sprint.create({
          data: {
            organizationId: ctx.organizationId,
            workspaceId: workspace.id,
            name: input.name,
            nameKey: sprintNameKey(input.name),
            goal: input.goal || null,
            startDate: new Date(`${input.startDate}T00:00:00.000Z`),
            endDate: new Date(`${input.endDate}T00:00:00.000Z`),
            createdById: ctx.userId,
          },
          select: { id: true },
        });
        await tx.sprintEvent.create({
          data: {
            organizationId: ctx.organizationId,
            sprintId: row.id,
            type: 'CREATED',
            actorId: ctx.userId,
          },
        });
        return row.id;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw this.nameTaken();
      throw error;
    }
    await this.audit.record({
      action: 'sprint.created',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'sprint',
      targetId: id,
      ip,
    });
    return this.dtoOf(ctx.organizationId, id);
  }

  private nameTaken(): ConflictException {
    return new ConflictException('A sprint with this name already exists in this workspace');
  }

  async update(
    ctx: OrgContext,
    sprintId: string,
    input: UpdateSprintInput,
    ip?: string,
  ): Promise<SprintDto> {
    const sprint = await this.findOrThrow(ctx.organizationId, sprintId);
    if (!sprintRules.canEdit(sprint.status)) {
      throw new ConflictException('A completed sprint cannot be changed');
    }
    // The dates must make sense together, also when only one of them is sent.
    const startDate = input.startDate ?? toDateStr(sprint.startDate)!;
    const endDate = input.endDate ?? toDateStr(sprint.endDate)!;
    const days = sprintDayCount(startDate, endDate);
    if (days < 1) throw new BadRequestException('The end date cannot be before the start date');
    if (days > SPRINT_MAX_DAYS) {
      throw new BadRequestException(`A sprint can last at most ${SPRINT_MAX_DAYS} days`);
    }
    const data: Prisma.SprintUncheckedUpdateInput = {};
    if (input.name !== undefined) {
      data.name = input.name;
      data.nameKey = sprintNameKey(input.name);
    }
    if (input.goal !== undefined) data.goal = input.goal || null;
    if (input.startDate !== undefined) data.startDate = new Date(`${startDate}T00:00:00.000Z`);
    if (input.endDate !== undefined) data.endDate = new Date(`${endDate}T00:00:00.000Z`);
    try {
      // `status` in the condition: if the sprint was completed a moment ago, nothing changes.
      const done = await this.prisma.sprint.updateMany({
        where: { id: sprintId, organizationId: ctx.organizationId, status: { not: 'COMPLETED' } },
        data,
      });
      if (done.count === 0) throw new ConflictException('A completed sprint cannot be changed');
    } catch (error) {
      if (isUniqueViolation(error)) throw this.nameTaken();
      throw error;
    }
    await this.audit.record({
      action: 'sprint.updated',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'sprint',
      targetId: sprintId,
      ip,
      metadata: { fields: Object.keys(input) },
    });
    return this.dtoOf(ctx.organizationId, sprintId);
  }

  /** Only planned sprints. Its task links and history go with it; the tasks themselves are untouched. */
  async remove(ctx: OrgContext, sprintId: string, ip?: string): Promise<void> {
    const sprint = await this.findOrThrow(ctx.organizationId, sprintId);
    if (!sprintRules.canDelete(sprint.status)) {
      throw new ConflictException('Only a planned sprint can be deleted');
    }
    const gone = await this.prisma.sprint.deleteMany({
      where: { id: sprintId, organizationId: ctx.organizationId, status: 'PLANNED' },
    });
    if (gone.count === 0) throw new ConflictException('Only a planned sprint can be deleted');
    await this.audit.record({
      action: 'sprint.deleted',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'sprint',
      targetId: sprintId,
      ip,
      metadata: { name: sprint.name },
    });
  }

  async start(ctx: OrgContext, sprintId: string, ip?: string): Promise<SprintDto> {
    const sprint = await this.findOrThrow(ctx.organizationId, sprintId);
    if (!canTransitionSprint(sprint.status as SprintStatus, 'ACTIVE')) {
      throw new ConflictException('Only a planned sprint can be started');
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        // The condition makes a double click (or two people) start it only once.
        const started = await tx.sprint.updateMany({
          where: { id: sprintId, organizationId: ctx.organizationId, status: 'PLANNED' },
          data: { status: 'ACTIVE', startedAt: new Date() },
        });
        if (started.count === 0)
          throw new ConflictException('Only a planned sprint can be started');
        await tx.sprintEvent.create({
          data: {
            organizationId: ctx.organizationId,
            sprintId,
            type: 'STARTED',
            actorId: ctx.userId,
          },
        });
      });
    } catch (error) {
      // The database allows one active sprint per workspace, even for simultaneous requests.
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          'Another sprint is already active in this workspace. Complete it first.',
        );
      }
      throw error;
    }
    await this.audit.record({
      action: 'sprint.started',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'sprint',
      targetId: sprintId,
      ip,
    });
    return this.dtoOf(ctx.organizationId, sprintId);
  }
}
