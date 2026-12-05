import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@worksync/database';
import type {
  AnalyticsQuery,
  WorkflowAnalyticsDto,
  WorkflowAnalyticsRow,
  WorkflowRunStatus,
} from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { resolveRange } from './analytics-range';
import { resolveScope } from './task-analytics.service';

const STATUSES: WorkflowRunStatus[] = ['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'SKIPPED'];
const LIMIT = 20;
const rate = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : null);

@Injectable()
export class WorkflowAnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Runs are counted by the day they were CREATED (queued). The workspace filter is the
   * workflow's workspace; the project filter is the project of the task the run was about.
   * Runs of archived projects and archived workflows are history and stay in.
   */
  async workflows(ctx: OrgContext, query: AnalyticsQuery): Promise<WorkflowAnalyticsDto> {
    const range = resolveRange(query.from, query.to);
    if ('error' in range) throw new BadRequestException(range.error);
    const scope = await resolveScope(this.prisma, ctx, query);

    const where = Prisma.sql`e."organizationId" = ${scope.organizationId}::uuid
      AND e."createdAt" >= ${range.start} AND e."createdAt" < ${range.endExclusive}
      ${scope.workspaceId ? Prisma.sql`AND w."workspaceId" = ${scope.workspaceId}::uuid` : Prisma.empty}
      ${scope.projectId ? Prisma.sql`AND e."context"->>'projectId' = ${scope.projectId}` : Prisma.empty}`;
    const from = Prisma.sql`"workflow_executions" e JOIN "workflows" w
      ON w."id" = e."workflowId" AND w."organizationId" = e."organizationId"`;

    const [byStatusRows, perWorkflow, perDay, duration] = await Promise.all([
      this.prisma.$queryRaw<{ status: WorkflowRunStatus; n: number }[]>`
        SELECT e."status"::text AS status, count(*)::int AS n FROM ${from} WHERE ${where} GROUP BY 1`,
      this.prisma.$queryRaw<{ id: string; name: string; status: WorkflowRunStatus; n: number }[]>`
        SELECT w."id" AS id, w."name" AS name, e."status"::text AS status, count(*)::int AS n
        FROM ${from} WHERE ${where} GROUP BY 1, 2, 3`,
      this.prisma.$queryRaw<{ day: string; status: WorkflowRunStatus; n: number }[]>`
        SELECT to_char((e."createdAt" AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day,
               e."status"::text AS status, count(*)::int AS n
        FROM ${from} WHERE ${where} GROUP BY 1, 2`,
      this.prisma.$queryRaw<{ n: number; ms: number | null }[]>`
        SELECT count(*)::int AS n,
               avg(extract(epoch FROM (e."finishedAt" - e."startedAt")) * 1000)::float8 AS ms
        FROM ${from}
        WHERE ${where} AND e."status" IN ('SUCCEEDED', 'FAILED')
          AND e."startedAt" IS NOT NULL AND e."finishedAt" IS NOT NULL`,
    ]);

    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<
      WorkflowRunStatus,
      number
    >;
    for (const r of byStatusRows) byStatus[r.status] = r.n;
    const total = STATUSES.reduce((a, s) => a + byStatus[s], 0);
    const finished = byStatus.SUCCEEDED + byStatus.FAILED;

    const grouped = new Map<string, WorkflowAnalyticsRow>();
    for (const r of perWorkflow) {
      const row = grouped.get(r.id) ?? {
        workflowId: r.id,
        name: r.name,
        total: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
        successRate: null,
      };
      row.total += r.n;
      if (r.status === 'SUCCEEDED') row.succeeded += r.n;
      if (r.status === 'FAILED') row.failed += r.n;
      if (r.status === 'SKIPPED') row.skipped += r.n;
      grouped.set(r.id, row);
    }
    const ranked = [...grouped.values()]
      .map((r) => ({ ...r, successRate: rate(r.succeeded, r.succeeded + r.failed) }))
      .sort((a, b) => b.total - a.total || a.workflowId.localeCompare(b.workflowId));

    const days = new Map(
      range.days.map((date) => [date, { date, total: 0, succeeded: 0, failed: 0, skipped: 0 }]),
    );
    for (const r of perDay) {
      const point = days.get(r.day);
      if (!point) continue;
      point.total += r.n;
      if (r.status === 'SUCCEEDED') point.succeeded += r.n;
      if (r.status === 'FAILED') point.failed += r.n;
      if (r.status === 'SKIPPED') point.skipped += r.n;
    }

    const d = duration[0];
    return {
      scope: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        from: range.from,
        to: range.to,
      },
      summary: {
        total,
        byStatus,
        finished,
        successRate: rate(byStatus.SUCCEEDED, finished),
        failureRate: rate(byStatus.FAILED, finished),
        duration: {
          averageMs: d?.ms == null ? null : Math.round(d.ms),
          measured: d?.n ?? 0,
        },
      },
      workflows: ranked.slice(0, LIMIT),
      truncated: ranked.length > LIMIT,
      series: [...days.values()],
    };
  }
}
