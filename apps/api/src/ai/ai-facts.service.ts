import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@worksync/database';
import { todayIso, type SprintReport, type TaskStatus } from '@worksync/shared';
import { PrismaService } from '../prisma/prisma.service';
import { clip } from './ai-prompts';
import type { RiskInput } from './ai-risk';

const CLOSED: TaskStatus[] = ['COMPLETED', 'CANCELLED'];
const DAY = 86_400_000;
const STALLED_DAYS = 14;
const DUE_SOON_DAYS = 7;
const FAILURE_DAYS = 14;
const EXAMPLES = 5;
const dateOnly = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const dayStart = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const addDays = (iso: string, days: number) =>
  new Date(Date.parse(iso) + days * DAY).toISOString().slice(0, 10);
const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

/**
 * Reads the facts a prompt is built from. Every query is scoped by the caller's organization, so
 * another tenant's id is "not found". Everything here is data any member of the organization can
 * already open; chat, documents and attachments are deliberately never read. People are counted,
 * never named, so no personal data leaves the system.
 */
@Injectable()
export class AiFactsService {
  constructor(private readonly prisma: PrismaService) {}

  // --------------------------------------------------------------------------- project

  async project(organizationId: string, projectId: string) {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, organizationId },
      select: {
        key: true,
        name: true,
        description: true,
        status: true,
        startDate: true,
        dueDate: true,
        archivedAt: true,
      },
    });
    if (!project) throw new NotFoundException('Project not found');
    const today = todayIso();
    const since = new Date(Date.now() - 30 * DAY);
    const base = { organizationId, projectId };
    const open = { ...base, status: { notIn: CLOSED } };
    const [byStatus, overdue, createdRecently, completedRecently, recent, overdueList] =
      await Promise.all([
        this.prisma.task.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
        this.prisma.task.count({ where: { ...open, dueDate: { lt: dayStart(today) } } }),
        this.prisma.task.count({ where: { ...base, createdAt: { gte: since } } }),
        this.prisma.task.count({ where: { ...base, completedAt: { gte: since } } }),
        this.prisma.task.findMany({
          where: base,
          orderBy: { updatedAt: 'desc' },
          take: 12,
          select: { number: true, title: true, status: true, priority: true, dueDate: true },
        }),
        this.prisma.task.findMany({
          where: { ...open, dueDate: { lt: dayStart(today) } },
          orderBy: { dueDate: 'asc' },
          take: 8,
          select: { number: true, title: true, status: true, dueDate: true },
        }),
      ]);
    const counts: Record<string, number> = {};
    for (const row of byStatus) counts[row.status] = row._count._all;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const done = counts.COMPLETED ?? 0;
    const cancelled = counts.CANCELLED ?? 0;
    const task = (t: { number: number; title: string; status: string }) => ({
      key: `${project.key}-${t.number}`,
      title: clip(t.title, 150),
      status: t.status,
    });
    return {
      today,
      project: {
        key: project.key,
        name: clip(project.name, 100),
        description: clip(project.description, 600),
        status: project.status,
        startDate: dateOnly(project.startDate),
        dueDate: dateOnly(project.dueDate),
        archived: project.archivedAt !== null,
      },
      tasks: {
        total,
        byStatus: counts,
        overdue,
        completionPercent: total - cancelled > 0 ? percent(done, total - cancelled) : null,
        createdLast30Days: createdRecently,
        completedLast30Days: completedRecently,
      },
      recentlyChanged: recent.map((t) => ({
        ...task(t),
        priority: t.priority,
        dueDate: dateOnly(t.dueDate),
      })),
      overdueTasks: overdueList.map((t) => ({ ...task(t), dueDate: dateOnly(t.dueDate) })),
    };
  }

  // ---------------------------------------------------------------------------- sprint

  async sprint(organizationId: string, sprintId: string) {
    const sprint = await this.prisma.sprint.findFirst({
      where: { id: sprintId, organizationId },
      select: {
        id: true,
        name: true,
        goal: true,
        status: true,
        startDate: true,
        endDate: true,
        report: true,
      },
    });
    if (!sprint) throw new NotFoundException('Sprint not found');

    type Line = {
      key: string;
      title: string;
      status: TaskStatus;
      estimate: number | null;
      outcome: string | null;
    };
    let lines: Line[];
    if (sprint.status === 'COMPLETED' && sprint.report) {
      // A finished sprint is described by its frozen report, as in the sprint analytics.
      lines = (sprint.report as unknown as SprintReport).tasks.map((t) => ({
        key: t.key,
        title: t.title,
        status: t.status,
        estimate: t.estimate,
        outcome: t.outcome,
      }));
    } else {
      const rows = await this.prisma.sprintTask.findMany({
        where: { sprintId, organizationId, isOpen: true },
        take: 500,
        select: {
          task: {
            select: {
              number: true,
              title: true,
              status: true,
              estimate: true,
              project: { select: { key: true } },
            },
          },
        },
      });
      lines = rows.map(({ task }) => ({
        key: `${task.project.key}-${task.number}`,
        title: task.title,
        status: task.status,
        estimate: task.estimate,
        outcome: null,
      }));
    }
    const counted = lines.filter((l) => l.status !== 'CANCELLED');
    const completed = counted.filter((l) => l.status === 'COMPLETED');
    const points = (list: Line[]) => list.reduce((a, l) => a + (l.estimate ?? 0), 0);
    return {
      today: todayIso(),
      sprint: {
        name: clip(sprint.name, 100),
        goal: clip(sprint.goal, 400),
        status: sprint.status,
        startDate: dateOnly(sprint.startDate),
        endDate: dateOnly(sprint.endDate),
      },
      totals: {
        tasksPlanned: counted.length,
        tasksCompleted: completed.length,
        completionPercent: counted.length > 0 ? percent(completed.length, counted.length) : null,
        pointsPlanned: points(counted),
        pointsCompleted: points(completed),
        carriedOver: lines.filter((l) => l.outcome === 'CARRIED_OVER').length,
        dropped: lines.filter((l) => l.outcome === 'DROPPED').length,
      },
      // The unfinished work first: that is what a reader needs to know about.
      tasks: [...lines]
        .sort((a, b) => Number(a.status === 'COMPLETED') - Number(b.status === 'COMPLETED'))
        .slice(0, 30)
        .map((l) => ({
          key: l.key,
          title: clip(l.title, 150),
          status: l.status,
          estimate: l.estimate,
          outcome: l.outcome,
        })),
      tasksNotListed: Math.max(0, lines.length - 30),
    };
  }

  // ------------------------------------------------------------------------------ task

  async task(organizationId: string, taskId: string) {
    const task = await this.prisma.task.findFirst({
      where: { id: taskId, organizationId },
      select: {
        id: true,
        number: true,
        title: true,
        description: true,
        status: true,
        priority: true,
        estimate: true,
        dueDate: true,
        createdAt: true,
        updatedAt: true,
        completedAt: true,
        project: { select: { key: true, name: true } },
        labels: { select: { label: { select: { name: true } } } },
        _count: { select: { assignees: true } },
      },
    });
    if (!task) throw new NotFoundException('Task not found');
    const key = (t: { number: number; project: { key: string } }) => `${t.project.key}-${t.number}`;
    const pick = { number: true, title: true, status: true, project: { select: { key: true } } };
    const [subtasks, blockedBy, blocking, comments] = await Promise.all([
      this.prisma.task.findMany({
        where: { parentTaskId: taskId, organizationId },
        orderBy: { number: 'asc' },
        take: 15,
        select: pick,
      }),
      this.prisma.taskDependency.findMany({
        where: { taskId },
        take: 10,
        select: { dependsOn: { select: pick } },
      }),
      this.prisma.taskDependency.count({ where: { dependsOnTaskId: taskId } }),
      this.prisma.taskComment.findMany({
        where: { taskId, organizationId },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { body: true, source: true, createdAt: true },
      }),
    ]);
    const line = (t: {
      number: number;
      title: string;
      status: string;
      project: { key: string };
    }) => ({
      key: key(t),
      title: clip(t.title, 150),
      status: t.status,
    });
    return {
      today: todayIso(),
      task: {
        key: key({ number: task.number, project: task.project }),
        title: clip(task.title, 200),
        description: clip(task.description, 2000),
        project: clip(task.project.name, 100),
        status: task.status,
        priority: task.priority,
        estimate: task.estimate,
        dueDate: dateOnly(task.dueDate),
        createdAt: dateOnly(task.createdAt),
        updatedAt: dateOnly(task.updatedAt),
        completedAt: dateOnly(task.completedAt),
        assigneeCount: task._count.assignees,
        labels: task.labels.map((l) => clip(l.label.name, 40)).slice(0, 10),
      },
      subtasks: subtasks.map(line),
      blockedBy: blockedBy.map((d) => line(d.dependsOn)),
      blockingCount: blocking,
      // Oldest first, so the thread reads in order. Authors are not named.
      latestComments: [...comments].reverse().map((c) => ({
        date: dateOnly(c.createdAt),
        automatic: c.source !== 'USER',
        text: clip(c.body, 400),
      })),
    };
  }

  // ------------------------------------------------------------------------------ risks

  /** Measured numbers for one project: the only input to the risk indicators. */
  async riskInput(
    organizationId: string,
    projectId: string,
  ): Promise<{ input: RiskInput; project: { key: string; name: string } }> {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, organizationId },
      select: { key: true, name: true, workspaceId: true },
    });
    if (!project) throw new NotFoundException('Project not found');
    const today = todayIso();
    const base = { organizationId, projectId };
    const open: Prisma.TaskWhereInput = { ...base, status: { notIn: CLOSED } };
    const blocked: Prisma.TaskWhereInput = {
      ...open,
      blockedBy: { some: { dependsOn: { status: { notIn: CLOSED } } } },
    };
    const unassigned: Prisma.TaskWhereInput = { ...open, assignees: { none: {} } };
    const stalled: Prisma.TaskWhereInput = {
      ...base,
      status: 'IN_PROGRESS',
      updatedAt: { lt: new Date(Date.now() - STALLED_DAYS * DAY) },
    };
    const dueSoon: Prisma.TaskWhereInput = {
      ...base,
      status: { in: ['BACKLOG', 'TODO'] },
      dueDate: { gte: dayStart(today), lte: dayStart(addDays(today, DUE_SOON_DAYS)) },
    };
    const overdue: Prisma.TaskWhereInput = { ...open, dueDate: { lt: dayStart(today) } };

    const examples = async (where: Prisma.TaskWhereInput) =>
      (
        await this.prisma.task.findMany({
          where,
          orderBy: [{ dueDate: 'asc' }, { number: 'asc' }],
          take: EXAMPLES,
          select: { number: true },
        })
      ).map((t) => `${project.key}-${t.number}`);
    const measure = async (where: Prisma.TaskWhereInput) => {
      const [count, keys] = await Promise.all([this.prisma.task.count({ where }), examples(where)]);
      return { count, keys };
    };

    const [openCount, o, b, u, s, d, activeSprint, failures] = await Promise.all([
      this.prisma.task.count({ where: open }),
      measure(overdue),
      measure(blocked),
      measure(unassigned),
      measure(stalled),
      measure(dueSoon),
      this.prisma.sprint.findFirst({
        where: { organizationId, workspaceId: project.workspaceId, status: 'ACTIVE' },
        select: { id: true, startDate: true, endDate: true },
      }),
      this.prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM "workflow_executions" e
        WHERE e."organizationId" = ${organizationId}::uuid AND e."status" = 'FAILED'
          AND e."context"->>'projectId' = ${projectId}
          AND e."createdAt" >= ${new Date(Date.now() - FAILURE_DAYS * DAY)}`,
    ]);

    let sprint: RiskInput['sprint'] = null;
    if (activeSprint) {
      const rows = await this.prisma.sprintTask.findMany({
        where: {
          sprintId: activeSprint.id,
          organizationId,
          isOpen: true,
          task: { projectId, status: { not: 'CANCELLED' } },
        },
        select: { task: { select: { status: true } } },
      });
      const start = activeSprint.startDate.getTime();
      const end = activeSprint.endDate.getTime() + DAY; // the end date is a whole day
      const now = Date.now();
      sprint = {
        planned: rows.length,
        done: rows.filter((r) => r.task.status === 'COMPLETED').length,
        elapsedPercent: Math.max(
          0,
          Math.min(100, Math.round(((now - start) / (end - start)) * 100)),
        ),
      };
    }

    return {
      project: { key: project.key, name: project.name },
      input: {
        open: openCount,
        overdue: o,
        blocked: b,
        unassigned: u,
        stalled: { ...s, days: STALLED_DAYS },
        dueSoon: { ...d, days: DUE_SOON_DAYS },
        sprint,
        workflowFailures: { count: failures[0]?.n ?? 0, days: FAILURE_DAYS },
      },
    };
  }
}
