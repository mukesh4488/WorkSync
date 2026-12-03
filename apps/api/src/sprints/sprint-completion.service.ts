import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@worksync/database';
import {
  canTransitionSprint,
  SPRINT_MAX_TASKS,
  todayIso,
  type SprintDto,
  type SprintReport,
  type SprintReportTask,
  type SprintStatus,
  type SprintTaskOutcome,
  type TaskStatus,
} from '@worksync/shared';
import { AuditService } from '../common/audit/audit.service';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { toDateStr } from '../projects/mappers';
import { buildBurndown, type StatusChange } from './burndown';
import { SprintsService } from './sprints.service';

/**
 * Completing a sprint, in one database transaction:
 *   1. lock the sprint row, so two people completing it at once cannot both succeed;
 *   2. decide each task's outcome (finished = DONE; unfinished = CARRIED_OVER into the chosen
 *      planned sprint, or DROPPED back to the backlog; cancelled = DROPPED);
 *   3. close the sprint's task links, open new ones in the next sprint, write history entries;
 *   4. write the frozen report and mark the sprint COMPLETED. The database refuses any later
 *      change to it (ADR-029).
 * If anything fails, nothing is saved.
 */
@Injectable()
export class SprintCompletionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sprints: SprintsService,
  ) {}

  async complete(
    ctx: OrgContext,
    sprintId: string,
    carryOverTo: string | null,
    ip?: string,
  ): Promise<SprintDto> {
    const first = await this.sprints.findOrThrow(ctx.organizationId, sprintId);
    if (!canTransitionSprint(first.status as SprintStatus, 'COMPLETED')) {
      throw new ConflictException('Only an active sprint can be completed');
    }
    if (carryOverTo === sprintId)
      throw new BadRequestException('Cannot carry work over into the same sprint');

    try {
      await this.prisma.$transaction((tx) => this.run(tx, ctx, sprintId, carryOverTo), {
        timeout: 30_000,
      });
    } catch (error) {
      // The chosen next sprint disappeared while we worked.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        throw new ConflictException('The sprint to carry work into no longer exists');
      }
      throw error;
    }
    await this.audit.record({
      action: 'sprint.completed',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'sprint',
      targetId: sprintId,
      ip,
      metadata: { carryOverTo },
    });
    return this.sprints.dtoOf(ctx.organizationId, sprintId);
  }

  private async run(
    tx: Prisma.TransactionClient,
    ctx: OrgContext,
    sprintId: string,
    carryOverTo: string | null,
  ): Promise<void> {
    const org = ctx.organizationId;
    // 1. Lock. A second request waits here, then sees the sprint is already COMPLETED.
    await tx.$queryRaw`SELECT id FROM sprints WHERE id = ${sprintId}::uuid FOR UPDATE`;
    const sprint = await tx.sprint.findFirst({ where: { id: sprintId, organizationId: org } });
    if (!sprint || sprint.status !== 'ACTIVE') {
      throw new ConflictException('Only an active sprint can be completed');
    }

    let target: { id: string; name: string } | null = null;
    if (carryOverTo) {
      await tx.$queryRaw`SELECT id FROM sprints WHERE id = ${carryOverTo}::uuid FOR UPDATE`;
      const next = await tx.sprint.findFirst({
        where: { id: carryOverTo, organizationId: org, workspaceId: sprint.workspaceId },
      });
      if (!next) throw new BadRequestException('Carry-over sprint not found in this workspace');
      if (next.status !== 'PLANNED') {
        throw new ConflictException(
          'Unfinished work can only be carried over into a planned sprint',
        );
      }
      target = { id: next.id, name: next.name };
    }

    // 2. Outcomes.
    const links = await tx.sprintTask.findMany({
      where: { sprintId, isOpen: true },
      select: {
        task: {
          select: {
            id: true,
            number: true,
            title: true,
            status: true,
            estimate: true,
            project: { select: { key: true } },
            assignees: { select: { user: { select: { name: true } } } },
          },
        },
      },
    });
    const rows = links.map((l) => {
      const t = l.task;
      const outcome: SprintTaskOutcome =
        t.status === 'COMPLETED'
          ? 'DONE'
          : t.status === 'CANCELLED'
            ? 'DROPPED'
            : target
              ? 'CARRIED_OVER'
              : 'DROPPED';
      return { task: t, outcome };
    });
    const carried = rows.filter((r) => r.outcome === 'CARRIED_OVER');
    if (target && carried.length) {
      const already = await tx.sprintTask.count({ where: { sprintId: target.id, isOpen: true } });
      if (already + carried.length > SPRINT_MAX_TASKS) {
        throw new ConflictException(`The next sprint can hold at most ${SPRINT_MAX_TASKS} tasks`);
      }
    }

    // 3. Close the links, then open new ones (the one-open-sprint rule needs this order).
    for (const outcome of ['DONE', 'CARRIED_OVER', 'DROPPED'] as const) {
      const ids = rows.filter((r) => r.outcome === outcome).map((r) => r.task.id);
      if (ids.length === 0) continue;
      await tx.sprintTask.updateMany({
        where: { sprintId, taskId: { in: ids }, isOpen: true },
        data: { isOpen: false, outcome },
      });
    }
    const meta = (t: (typeof rows)[number]['task']) => ({
      key: `${t.project.key}-${t.number}`,
      title: t.title,
      status: t.status,
      estimate: t.estimate,
    });
    if (target && carried.length) {
      await tx.sprintTask.createMany({
        data: carried.map((r) => ({
          sprintId: target!.id,
          taskId: r.task.id,
          organizationId: org,
          addedById: ctx.userId,
        })),
      });
      await tx.sprintEvent.createMany({
        data: carried.flatMap((r) => [
          {
            organizationId: org,
            sprintId,
            type: 'TASK_CARRIED_OVER' as const,
            taskId: r.task.id,
            actorId: ctx.userId,
            metadata: { ...meta(r.task), to: target!.name },
          },
          {
            organizationId: org,
            sprintId: target!.id,
            type: 'TASK_ADDED' as const,
            taskId: r.task.id,
            actorId: ctx.userId,
            metadata: { ...meta(r.task), carriedOverFrom: sprint.name },
          },
        ]),
      });
    }

    // 4. The frozen report.
    const now = new Date();
    const report = await this.buildReport(tx, sprint, rows, target, now);
    await tx.sprintEvent.create({
      data: {
        organizationId: org,
        sprintId,
        type: 'COMPLETED',
        actorId: ctx.userId,
        metadata: {
          completed: report.totals.completed,
          carriedOver: report.totals.carriedOver,
          dropped: report.totals.dropped,
        },
      },
    });
    const done = await tx.sprint.updateMany({
      where: { id: sprintId, organizationId: org, status: 'ACTIVE' },
      data: {
        status: 'COMPLETED',
        completedAt: now,
        report: report as unknown as Prisma.InputJsonValue,
      },
    });
    if (done.count !== 1) throw new ConflictException('Only an active sprint can be completed');
  }

  private async buildReport(
    tx: Prisma.TransactionClient,
    sprint: { id: string; startDate: Date; endDate: Date; startedAt: Date | null },
    rows: {
      task: {
        id: string;
        number: number;
        title: string;
        status: TaskStatus;
        estimate: number | null;
        project: { key: string };
        assignees: { user: { name: string } }[];
      };
      outcome: SprintTaskOutcome;
    }[],
    target: { id: string; name: string } | null,
    now: Date,
  ): Promise<SprintReport> {
    const tasks: SprintReportTask[] = rows.map(({ task, outcome }) => ({
      taskId: task.id,
      key: `${task.project.key}-${task.number}`,
      title: task.title,
      status: task.status,
      estimate: task.estimate,
      outcome,
      assignees: task.assignees.map((a) => a.user.name),
    }));
    const unit = rows.some((r) => r.task.estimate !== null) ? 'points' : 'tasks';
    const countedPoints = (list: typeof tasks) => list.reduce((a, t) => a + (t.estimate ?? 0), 0);
    const notCancelled = tasks.filter((t) => t.status !== 'CANCELLED');

    // Scope: what was in at the start, and what changed while it ran.
    const events = await tx.sprintEvent.findMany({
      where: {
        sprintId: sprint.id,
        type: { in: ['TASK_ADDED', 'TASK_REMOVED'] },
        taskId: { not: null },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { type: true, taskId: true, createdAt: true },
    });
    const startedAt = sprint.startedAt ?? now;
    const before = new Set<string>();
    let added = 0;
    let removed = 0;
    for (const e of events) {
      if (e.createdAt <= startedAt) {
        if (e.type === 'TASK_ADDED') before.add(e.taskId!);
        else before.delete(e.taskId!);
      } else if (e.type === 'TASK_ADDED') added += 1;
      else removed += 1;
    }

    const ids = [...new Set(events.map((e) => e.taskId!))];
    const [taskRows, history] = await Promise.all([
      tx.task.findMany({
        where: { id: { in: ids } },
        select: { id: true, status: true, estimate: true },
      }),
      tx.taskHistory.findMany({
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
    const startDate = toDateStr(sprint.startDate)!;
    const endDate = toDateStr(sprint.endDate)!;
    const today = todayIso();
    const burndown = buildBurndown({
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

    const people = new Map<string, { completed: number; open: number }>();
    for (const t of tasks) {
      for (const name of t.assignees.length ? t.assignees : ['Unassigned']) {
        const p = people.get(name) ?? { completed: 0, open: 0 };
        if (t.outcome === 'DONE') p.completed += 1;
        else if (t.status !== 'CANCELLED') p.open += 1;
        people.set(name, p);
      }
    }

    return {
      version: 1,
      generatedAt: now.toISOString(),
      unit,
      scope: { atStart: before.size, added, removed, atEnd: tasks.length },
      totals: {
        completed: tasks.filter((t) => t.outcome === 'DONE').length,
        carriedOver: tasks.filter((t) => t.outcome === 'CARRIED_OVER').length,
        dropped: tasks.filter((t) => t.outcome === 'DROPPED').length,
        points: {
          planned: countedPoints(notCancelled),
          completed: countedPoints(tasks.filter((t) => t.outcome === 'DONE')),
        },
      },
      carriedOverTo: target,
      byAssignee: [...people.entries()]
        .map(([name, v]) => ({ name, ...v }))
        .sort((a, b) => b.completed - a.completed || a.name.localeCompare(b.name)),
      burndown,
      tasks: tasks.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true })),
    };
  }
}
