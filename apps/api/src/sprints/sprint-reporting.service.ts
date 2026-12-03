import { ConflictException, Injectable } from '@nestjs/common';
import {
  computeProgress,
  sprintDayCount,
  TASK_STATUS_ORDER,
  todayIso,
  type SprintEventDto,
  type SprintReport,
  type SprintStatsDto,
  type TaskStatus,
  type VelocityPoint,
} from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { toDateStr, toUserRef, userRefSelect } from '../projects/mappers';
import { buildBurndown, type StatusChange } from './burndown';
import { SprintsService } from './sprints.service';

const emptyByStatus = () =>
  Object.fromEntries(TASK_STATUS_ORDER.map((s) => [s, 0])) as Record<TaskStatus, number>;
const isOpenWork = (s: string) => s !== 'COMPLETED' && s !== 'CANCELLED';
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00.000Z`) / 86_400_000;

/**
 * Read-only numbers about a sprint. An open sprint is computed live from its tasks and their
 * history; a completed sprint is read from the report that was frozen when it was completed.
 */
@Injectable()
export class SprintReportingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sprints: SprintsService,
  ) {}

  async stats(ctx: OrgContext, sprintId: string): Promise<SprintStatsDto> {
    const sprint = await this.sprints.findOrThrow(ctx.organizationId, sprintId);
    const startDate = toDateStr(sprint.startDate)!;
    const endDate = toDateStr(sprint.endDate)!;
    const total = sprintDayCount(startDate, endDate);

    if (sprint.status === 'COMPLETED')
      return this.fromReport(sprintId, sprint.report as unknown as SprintReport, total);

    const today = todayIso();
    const links = await this.prisma.sprintTask.findMany({
      where: { sprintId, isOpen: true },
      select: { task: { select: { id: true, status: true, estimate: true, dueDate: true } } },
    });
    const tasks = links.map((l) => l.task);
    const byStatus = emptyByStatus();
    let overdue = 0;
    for (const t of tasks) {
      byStatus[t.status] += 1;
      if (isOpenWork(t.status) && t.dueDate && toDateStr(t.dueDate)! < today) overdue += 1;
    }
    const counted = tasks.filter((t) => t.status !== 'CANCELLED');
    const sum = (rows: typeof tasks) => rows.reduce((a, t) => a + (t.estimate ?? 0), 0);
    const pointsTotal = sum(counted);
    const pointsDone = sum(counted.filter((t) => t.status === 'COMPLETED'));
    const unit = tasks.some((t) => t.estimate !== null) ? 'points' : 'tasks';

    const elapsed = Math.max(0, Math.min(total, dayNumber(today) - dayNumber(startDate) + 1));
    let burndown: SprintStatsDto['burndown'] = [];
    if (sprint.status === 'ACTIVE')
      burndown = await this.liveBurndown(sprintId, startDate, endDate, today, unit);

    return {
      sprintId,
      total: tasks.length,
      completed: byStatus.COMPLETED,
      cancelled: byStatus.CANCELLED,
      remaining: tasks.filter((t) => isOpenWork(t.status)).length,
      overdue,
      byStatus,
      progress: computeProgress(byStatus),
      points: {
        total: pointsTotal,
        completed: pointsDone,
        remaining: pointsTotal - pointsDone,
        unestimatedTasks: counted.filter((t) => t.estimate === null).length,
      },
      days: { total, elapsed, remaining: total - elapsed },
      unit,
      burndown,
    };
  }

  private async liveBurndown(
    sprintId: string,
    startDate: string,
    endDate: string,
    today: string,
    unit: 'points' | 'tasks',
  ) {
    const events = await this.prisma.sprintEvent.findMany({
      where: { sprintId, type: { in: ['TASK_ADDED', 'TASK_REMOVED'] }, taskId: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { type: true, taskId: true, createdAt: true },
    });
    const ids = [...new Set(events.map((e) => e.taskId!))];
    const [taskRows, history] = await Promise.all([
      this.prisma.task.findMany({
        where: { id: { in: ids } },
        select: { id: true, status: true, estimate: true },
      }),
      this.prisma.taskHistory.findMany({
        where: { taskId: { in: ids }, field: 'status' },
        orderBy: { createdAt: 'asc' },
        select: { taskId: true, createdAt: true, oldValue: true, newValue: true },
      }),
    ]);
    const changes = new Map<string, StatusChange[]>();
    for (const h of history) {
      const list = changes.get(h.taskId) ?? [];
      list.push({ at: h.createdAt, from: h.oldValue, to: h.newValue });
      changes.set(h.taskId, list);
    }
    return buildBurndown({
      startDate,
      endDate,
      asOf: today < endDate ? today : endDate,
      unit,
      events: events.map((e) => ({
        type: e.type as 'TASK_ADDED' | 'TASK_REMOVED',
        taskId: e.taskId!,
        at: e.createdAt,
      })),
      tasks: new Map(taskRows.map((t) => [t.id, { estimate: t.estimate, status: t.status }])),
      statusChanges: changes,
    });
  }

  private fromReport(sprintId: string, report: SprintReport, totalDays: number): SprintStatsDto {
    const byStatus = emptyByStatus();
    for (const t of report.tasks) byStatus[t.status] += 1;
    const counted = report.tasks.filter((t) => t.status !== 'CANCELLED');
    const pointsTotal = counted.reduce((a, t) => a + (t.estimate ?? 0), 0);
    const pointsDone = report.tasks
      .filter((t) => t.outcome === 'DONE')
      .reduce((a, t) => a + (t.estimate ?? 0), 0);
    return {
      sprintId,
      total: report.tasks.length,
      completed: report.totals.completed,
      cancelled: byStatus.CANCELLED,
      remaining: report.tasks.filter((t) => isOpenWork(t.status)).length,
      overdue: 0, // nothing is "late" in a finished sprint
      byStatus,
      progress: computeProgress(byStatus),
      points: {
        total: pointsTotal,
        completed: pointsDone,
        remaining: pointsTotal - pointsDone,
        unestimatedTasks: counted.filter((t) => t.estimate === null).length,
      },
      days: { total: totalDays, elapsed: totalDays, remaining: 0 },
      unit: report.unit,
      burndown: report.burndown,
    };
  }

  async report(ctx: OrgContext, sprintId: string): Promise<SprintReport> {
    const sprint = await this.sprints.findOrThrow(ctx.organizationId, sprintId);
    if (sprint.status !== 'COMPLETED' || !sprint.report) {
      throw new ConflictException('The report is available once the sprint is completed');
    }
    return sprint.report as unknown as SprintReport;
  }

  async history(ctx: OrgContext, sprintId: string, limit = 200): Promise<SprintEventDto[]> {
    await this.sprints.findOrThrow(ctx.organizationId, sprintId);
    const rows = await this.prisma.sprintEvent.findMany({
      where: { sprintId, organizationId: ctx.organizationId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { actor: { select: userRefSelect } },
    });
    return rows.map((e) => ({
      id: e.id,
      type: e.type,
      taskId: e.taskId,
      actor: e.actor ? toUserRef(e.actor) : null,
      metadata: (e.metadata as Record<string, unknown> | null) ?? null,
      createdAt: e.createdAt.toISOString(),
    }));
  }

  /** The last completed sprints, oldest first, so a chart can read left to right. */
  async velocity(ctx: OrgContext, workspaceId?: string, limit = 10): Promise<VelocityPoint[]> {
    const rows = await this.prisma.sprint.findMany({
      where: {
        organizationId: ctx.organizationId,
        status: 'COMPLETED',
        ...(workspaceId ? { workspaceId } : {}),
      },
      orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
      take: limit,
      select: { id: true, name: true, completedAt: true, report: true },
    });
    return rows.reverse().map((r) => {
      const report = r.report as unknown as SprintReport;
      const points = report.unit === 'points';
      return {
        sprintId: r.id,
        name: r.name,
        completedAt: r.completedAt!.toISOString(),
        unit: report.unit,
        committed: points
          ? report.totals.points.planned
          : report.tasks.filter((t) => t.status !== 'CANCELLED').length,
        completed: points ? report.totals.points.completed : report.totals.completed,
      };
    });
  }
}
