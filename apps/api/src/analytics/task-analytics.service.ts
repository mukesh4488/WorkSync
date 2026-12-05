import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@worksync/database';
import {
  computeProgress,
  todayIso,
  type AnalyticsQuery,
  type TaskAnalyticsDto,
  type TaskPriority,
  type TaskStatus,
} from '@worksync/shared';
import { BadRequestException } from '@nestjs/common';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { resolveRange } from './analytics-range';

const STATUSES: TaskStatus[] = [
  'BACKLOG',
  'TODO',
  'IN_PROGRESS',
  'IN_REVIEW',
  'COMPLETED',
  'CANCELLED',
];
const PRIORITIES: TaskPriority[] = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const CLOSED: TaskStatus[] = ['COMPLETED', 'CANCELLED'];
const WORKLOAD_LIMIT = 20;

export interface Scope {
  organizationId: string;
  workspaceId: string | null;
  projectId: string | null;
  /** The workspace the chosen project belongs to (for analyses that are organized by workspace). */
  projectWorkspaceId: string | null;
}

/** Checks the filters belong to this organization (another tenant's id is "not found"). */
export async function resolveScope(
  prisma: PrismaService,
  ctx: OrgContext,
  q: Pick<AnalyticsQuery, 'workspaceId' | 'projectId'>,
): Promise<Scope> {
  if (q.workspaceId) {
    const ws = await prisma.workspace.findFirst({
      where: { id: q.workspaceId, organizationId: ctx.organizationId },
      select: { id: true },
    });
    if (!ws) throw new NotFoundException('Workspace not found');
  }
  let projectWorkspaceId: string | null = null;
  if (q.projectId) {
    const project = await prisma.project.findFirst({
      where: {
        id: q.projectId,
        organizationId: ctx.organizationId,
        ...(q.workspaceId ? { workspaceId: q.workspaceId } : {}),
      },
      select: { id: true, workspaceId: true },
    });
    if (!project) throw new NotFoundException('Project not found');
    projectWorkspaceId = project.workspaceId;
  }
  return {
    organizationId: ctx.organizationId,
    workspaceId: q.workspaceId ?? null,
    projectId: q.projectId ?? null,
    projectWorkspaceId,
  };
}

/** The projects an analysis covers, as a Prisma filter (archived ones only if picked on purpose). */
export const projectFilter = (s: Scope): Prisma.ProjectWhereInput => ({
  organizationId: s.organizationId,
  ...(s.projectId ? { id: s.projectId } : { archivedAt: null }),
  ...(s.workspaceId ? { workspaceId: s.workspaceId } : {}),
});

/** The same filter for raw SQL (`p` is the projects table). */
export const projectSql = (s: Scope): Prisma.Sql =>
  Prisma.sql`p."organizationId" = ${s.organizationId}::uuid
    ${s.projectId ? Prisma.sql`AND p."id" = ${s.projectId}::uuid` : Prisma.sql`AND p."archivedAt" IS NULL`}
    ${s.workspaceId ? Prisma.sql`AND p."workspaceId" = ${s.workspaceId}::uuid` : Prisma.empty}`;

@Injectable()
export class TaskAnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  async tasks(ctx: OrgContext, query: AnalyticsQuery): Promise<TaskAnalyticsDto> {
    const range = resolveRange(query.from, query.to);
    if ('error' in range) throw new BadRequestException(range.error);
    const scope = await resolveScope(this.prisma, ctx, query);
    const taskWhere: Prisma.TaskWhereInput = {
      organizationId: scope.organizationId,
      project: projectFilter(scope),
    };
    const today = new Date(`${todayIso()}T00:00:00.000Z`);
    const open = { notIn: CLOSED };

    const [byStatusRows, byPriorityRows, overdue, unassigned, openRows, overdueRows] =
      await Promise.all([
        this.prisma.task.groupBy({ by: ['status'], where: taskWhere, _count: true }),
        this.prisma.task.groupBy({ by: ['priority'], where: taskWhere, _count: true }),
        this.prisma.task.count({ where: { ...taskWhere, status: open, dueDate: { lt: today } } }),
        this.prisma.task.count({
          where: { ...taskWhere, status: open, assignees: { none: {} } },
        }),
        this.prisma.taskAssignee.groupBy({
          by: ['userId'],
          where: { task: { ...taskWhere, status: open } },
          _count: true,
        }),
        this.prisma.taskAssignee.groupBy({
          by: ['userId'],
          where: { task: { ...taskWhere, status: open, dueDate: { lt: today } } },
          _count: true,
        }),
      ]);

    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;
    for (const r of byStatusRows) byStatus[r.status] = r._count;
    const byPriority = Object.fromEntries(PRIORITIES.map((p) => [p, 0])) as Record<
      TaskPriority,
      number
    >;
    for (const r of byPriorityRows) byPriority[r.priority] = r._count;
    const total = STATUSES.reduce((sum, s) => sum + byStatus[s], 0);

    const overdueBy = new Map(overdueRows.map((r) => [r.userId, r._count]));
    const ranked = openRows
      .map((r) => ({ userId: r.userId, open: r._count, overdue: overdueBy.get(r.userId) ?? 0 }))
      .sort((a, b) => b.open - a.open || a.userId.localeCompare(b.userId));
    const top = ranked.slice(0, WORKLOAD_LIMIT);
    const users = await this.prisma.user.findMany({
      where: { id: { in: top.map((r) => r.userId) } },
      select: { id: true, name: true },
    });
    const nameOf = new Map(users.map((u) => [u.id, u.name]));

    const [created, completed, cycle] = await Promise.all([
      this.dailyCounts(scope, 'createdAt', range.start, range.endExclusive, false),
      this.dailyCounts(scope, 'completedAt', range.start, range.endExclusive, true),
      this.cycle(scope, range.start, range.endExclusive),
    ]);

    return {
      scope: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        from: range.from,
        to: range.to,
      },
      summary: {
        total,
        open: total - byStatus.COMPLETED - byStatus.CANCELLED,
        completed: byStatus.COMPLETED,
        cancelled: byStatus.CANCELLED,
        overdue,
        completionRate: computeProgress(byStatus),
      },
      byStatus,
      byPriority,
      workload: {
        people: top.map((r) => ({ ...r, name: nameOf.get(r.userId) ?? 'Unknown' })),
        unassigned,
        truncated: ranked.length > WORKLOAD_LIMIT,
      },
      series: range.days.map((date) => ({
        date,
        created: created.get(date) ?? 0,
        completed: completed.get(date) ?? 0,
      })),
      cycle,
    };
  }

  /** Tasks per UTC day for one timestamp column, in one grouped query. */
  private async dailyCounts(
    scope: Scope,
    column: 'createdAt' | 'completedAt',
    start: Date,
    endExclusive: Date,
    completedOnly: boolean,
  ): Promise<Map<string, number>> {
    const col = Prisma.raw(`t."${column}"`);
    const rows = await this.prisma.$queryRaw<{ day: string; n: number }[]>`
      SELECT to_char((${col} AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day, count(*)::int AS n
      FROM "tasks" t JOIN "projects" p ON p."id" = t."projectId"
      WHERE t."organizationId" = ${scope.organizationId}::uuid AND ${projectSql(scope)}
        AND ${col} >= ${start} AND ${col} < ${endExclusive}
        ${completedOnly ? Prisma.sql`AND t."status" = 'COMPLETED'` : Prisma.empty}
      GROUP BY 1`;
    return new Map(rows.map((r) => [r.day, r.n]));
  }

  private async cycle(scope: Scope, start: Date, endExclusive: Date) {
    const [row] = await this.prisma.$queryRaw<{ n: number; days: number | null }[]>`
      SELECT count(*)::int AS n,
             avg(extract(epoch FROM (t."completedAt" - t."createdAt")) / 86400)::float8 AS days
      FROM "tasks" t JOIN "projects" p ON p."id" = t."projectId"
      WHERE t."organizationId" = ${scope.organizationId}::uuid AND ${projectSql(scope)}
        AND t."status" = 'COMPLETED' AND t."completedAt" >= ${start} AND t."completedAt" < ${endExclusive}`;
    return {
      completedInRange: row?.n ?? 0,
      averageDays: row?.days == null ? null : Math.round(row.days * 10) / 10,
    };
  }
}
