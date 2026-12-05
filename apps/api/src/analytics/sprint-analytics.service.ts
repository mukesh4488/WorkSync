import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@worksync/database';
import type {
  AnalyticsQuery,
  SprintAnalyticsDto,
  SprintAnalyticsRow,
  SprintReport,
} from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { resolveRange } from './analytics-range';
import { resolveScope } from './task-analytics.service';

const LIMIT = 200;
const rate = (done: number, planned: number) =>
  planned > 0 ? Math.round((done / planned) * 100) : null;
const average = (values: number[]) =>
  values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10 : null;
const dateStr = (d: Date) => d.toISOString().slice(0, 10);

interface LiveRow {
  sprintId: string;
  planned: number;
  done: number;
  pointsPlanned: number;
  pointsDone: number;
}

@Injectable()
export class SprintAnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  async sprints(ctx: OrgContext, query: AnalyticsQuery): Promise<SprintAnalyticsDto> {
    const range = resolveRange(query.from, query.to);
    if ('error' in range) throw new BadRequestException(range.error);
    const scope = await resolveScope(this.prisma, ctx, query);
    // Sprints belong to a workspace: a project filter means "that project's workspace".
    const workspaceId = scope.workspaceId ?? scope.projectWorkspaceId;

    const found = await this.prisma.sprint.findMany({
      where: {
        organizationId: scope.organizationId,
        ...(workspaceId ? { workspaceId } : {}),
        startDate: { lte: new Date(`${range.to}T00:00:00.000Z`) },
        endDate: { gte: new Date(`${range.from}T00:00:00.000Z`) },
      },
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
      take: LIMIT + 1,
      select: {
        id: true,
        name: true,
        workspaceId: true,
        status: true,
        startDate: true,
        endDate: true,
        completedAt: true,
        report: true,
      },
    });
    const truncated = found.length > LIMIT;
    const sprints = found.slice(0, LIMIT);

    // Planned and active sprints are live: one grouped query for all of them.
    const liveIds = sprints.filter((s) => s.status !== 'COMPLETED').map((s) => s.id);
    const live = await this.liveRows(liveIds, scope.projectId);

    // A completed sprint's numbers come from its frozen report (what was true when it ended).
    // With a project filter, only that project's tasks are counted.
    const reports = sprints.filter((s) => s.status === 'COMPLETED' && s.report);
    const projectOf = scope.projectId
      ? new Set(
          (
            await this.prisma.task.findMany({
              where: {
                projectId: scope.projectId,
                id: {
                  in: reports.flatMap((s) =>
                    (s.report as unknown as SprintReport).tasks.map((t) => t.taskId),
                  ),
                },
              },
              select: { id: true },
            })
          ).map((t) => t.id),
        )
      : null;

    const rows: SprintAnalyticsRow[] = [];
    for (const s of sprints) {
      const base = {
        id: s.id,
        name: s.name,
        workspaceId: s.workspaceId,
        status: s.status,
        startDate: dateStr(s.startDate),
        endDate: dateStr(s.endDate),
        completedAt: s.completedAt?.toISOString() ?? null,
      };
      if (s.status === 'COMPLETED') {
        if (!s.report) continue;
        const report = s.report as unknown as SprintReport;
        const tasks = report.tasks.filter((t) => !projectOf || projectOf.has(t.taskId));
        if (projectOf && tasks.length === 0) continue;
        const counted = tasks.filter((t) => t.status !== 'CANCELLED');
        const done = counted.filter((t) => t.status === 'COMPLETED');
        const sum = (list: typeof tasks) => list.reduce((a, t) => a + (t.estimate ?? 0), 0);
        rows.push({
          ...base,
          tasks: { planned: counted.length, completed: done.length },
          points: { planned: sum(counted), completed: sum(done) },
          completionRate: rate(done.length, counted.length),
          carriedOver: tasks.filter((t) => t.outcome === 'CARRIED_OVER').length,
          dropped: tasks.filter((t) => t.outcome === 'DROPPED').length,
          scopeChange: projectOf
            ? null
            : { added: report.scope.added, removed: report.scope.removed },
        });
      } else {
        const l = live.get(s.id);
        if (scope.projectId && !l) continue;
        rows.push({
          ...base,
          tasks: { planned: l?.planned ?? 0, completed: l?.done ?? 0 },
          points: { planned: l?.pointsPlanned ?? 0, completed: l?.pointsDone ?? 0 },
          completionRate: rate(l?.done ?? 0, l?.planned ?? 0),
          carriedOver: null,
          dropped: null,
          scopeChange: null,
        });
      }
    }

    const finished = rows.filter((r) => r.status === 'COMPLETED');
    const sumOf = (pick: (r: SprintAnalyticsRow) => number) =>
      finished.reduce((a, r) => a + pick(r), 0);
    const tasksPlanned = sumOf((r) => r.tasks.planned);
    const tasksCompleted = sumOf((r) => r.tasks.completed);
    return {
      scope: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        from: range.from,
        to: range.to,
      },
      counts: {
        total: rows.length,
        planned: rows.filter((r) => r.status === 'PLANNED').length,
        active: rows.filter((r) => r.status === 'ACTIVE').length,
        completed: finished.length,
      },
      completed: {
        tasksPlanned,
        tasksCompleted,
        completionRate: rate(tasksCompleted, tasksPlanned),
        pointsPlanned: sumOf((r) => r.points.planned),
        pointsCompleted: sumOf((r) => r.points.completed),
        averageVelocityPoints: average(finished.map((r) => r.points.completed)),
        averageVelocityTasks: average(finished.map((r) => r.tasks.completed)),
        carriedOver: sumOf((r) => r.carriedOver ?? 0),
        dropped: sumOf((r) => r.dropped ?? 0),
      },
      sprints: rows,
      truncated,
    };
  }

  private async liveRows(sprintIds: string[], projectId: string | null) {
    const result = new Map<string, LiveRow>();
    if (sprintIds.length === 0) return result;
    const rows = await this.prisma.$queryRaw<LiveRow[]>`
      SELECT st."sprintId" AS "sprintId",
             count(*) FILTER (WHERE t."status" <> 'CANCELLED')::int AS planned,
             count(*) FILTER (WHERE t."status" = 'COMPLETED')::int AS done,
             COALESCE(sum(t."estimate") FILTER (WHERE t."status" <> 'CANCELLED'), 0)::int AS "pointsPlanned",
             COALESCE(sum(t."estimate") FILTER (WHERE t."status" = 'COMPLETED'), 0)::int AS "pointsDone"
      FROM "sprint_tasks" st JOIN "tasks" t ON t."id" = st."taskId"
      WHERE st."sprintId" = ANY(${sprintIds}::uuid[]) AND st."isOpen" = true
        ${projectId ? Prisma.sql`AND t."projectId" = ${projectId}::uuid` : Prisma.empty}
      GROUP BY st."sprintId"`;
    for (const r of rows) result.set(r.sprintId, r);
    return result;
  }
}
