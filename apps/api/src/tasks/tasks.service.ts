import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@worksync/database';
import {
  isClosedStatus,
  Permission,
  roleHasPermission,
  type CreateTaskInput,
  type ListTasksQuery,
  type MoveTaskInput,
  type Paginated,
  type TaskDetailDto,
  type TaskHistoryDto,
  type TaskRef,
  type TaskStatus,
  type TaskSummaryDto,
  type UpdateTaskInput,
} from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { escapeLike } from '../common/like';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityService } from '../projects/activity.service';
import { fromDateStr, toDateStr, toUserRef, todayDate, userRefSelect } from '../projects/mappers';
import { ProjectsService } from '../projects/projects.service';
import { StorageService } from '../storage/storage.service';
import { actorSourceMeta, type ChangeActor, type TaskScope } from './change-actor';
import { TaskEventsService } from './task-events.service';
import { toAttachmentDto } from './attachments.service';
import { computePosition, POSITION_GAP } from './position';

const CLOSED: TaskStatus[] = ['COMPLETED', 'CANCELLED'];

const taskInclude = {
  project: { select: { id: true, key: true, name: true, archivedAt: true, workspaceId: true } },
  assignees: { include: { user: { select: userRefSelect } }, orderBy: { assignedAt: 'asc' } },
  labels: { include: { label: true } },
  blockedBy: { include: { dependsOn: { select: { status: true } } } },
  _count: { select: { subtasks: true, comments: true, attachments: true } },
  // The one open (planned/active) sprint the task is in. The DB allows at most one.
  sprintTasks: {
    where: { isOpen: true },
    select: { sprint: { select: { id: true, name: true } } },
  },
} satisfies Prisma.TaskInclude;
type TaskRow = Prisma.TaskGetPayload<{ include: typeof taskInclude }>;

export type { ChangeActor };

interface Change {
  field: string;
  oldValue: string | null;
  newValue: string | null;
}

@Injectable()
export class TasksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly projects: ProjectsService,
    private readonly activity: ActivityService,
    private readonly storage: StorageService,
    private readonly events: TaskEventsService,
  ) {}

  // ---------------------------------------------------------------- mapping

  private toSummary(row: TaskRow, subtasksCompleted = 0): TaskSummaryDto {
    return {
      id: row.id,
      key: `${row.project.key}-${row.number}`,
      number: row.number,
      projectId: row.projectId,
      projectKey: row.project.key,
      projectName: row.project.name,
      title: row.title,
      status: row.status,
      priority: row.priority,
      dueDate: toDateStr(row.dueDate),
      completedAt: row.completedAt?.toISOString() ?? null,
      estimate: row.estimate,
      sprint: row.sprintTasks[0]?.sprint ?? null,
      position: row.position,
      parentTaskId: row.parentTaskId,
      assignees: row.assignees.map((a) => toUserRef(a.user)),
      labels: row.labels.map((l) => ({
        id: l.label.id,
        projectId: l.label.projectId,
        name: l.label.name,
        color: l.label.color,
      })),
      subtaskCount: row._count.subtasks,
      subtasksCompleted,
      commentCount: row._count.comments,
      attachmentCount: row._count.attachments,
      blocked: row.blockedBy.some((d) => !isClosedStatus(d.dependsOn.status)),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private async completedSubtaskCounts(taskIds: string[]): Promise<Map<string, number>> {
    if (taskIds.length === 0) return new Map();
    const rows = await this.prisma.task.groupBy({
      by: ['parentTaskId'],
      where: { parentTaskId: { in: taskIds }, status: 'COMPLETED' },
      _count: true,
    });
    return new Map(rows.map((r) => [r.parentTaskId!, r._count]));
  }

  private async summaries(rows: TaskRow[]): Promise<TaskSummaryDto[]> {
    const done = await this.completedSubtaskCounts(rows.map((r) => r.id));
    return rows.map((r) => this.toSummary(r, done.get(r.id) ?? 0));
  }

  // ---------------------------------------------------------------- lookups

  /** Always filtered by organization: another tenant's task id is simply "not found". */
  private async findRow(organizationId: string, taskId: string): Promise<TaskRow> {
    const row = await this.prisma.task.findFirst({
      where: { id: taskId, organizationId },
      include: taskInclude,
    });
    if (!row) throw new NotFoundException('Task not found');
    return row;
  }

  /** A task that may be changed: found in this organization and not inside an archived project. */
  private async findWritable(organizationId: string, taskId: string): Promise<TaskRow> {
    const row = await this.findRow(organizationId, taskId);
    this.projects.assertWritable(row.project);
    return row;
  }

  private async assertOrgMembers(
    organizationId: string,
    userIds: string[],
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    if (userIds.length === 0) return;
    const found = await client.organizationMember.count({
      where: { organizationId, userId: { in: userIds } },
    });
    if (found !== new Set(userIds).size) {
      throw new BadRequestException('Every assignee must be a member of this organization');
    }
  }

  private async assertProjectLabels(
    projectId: string,
    labelIds: string[],
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    if (labelIds.length === 0) return;
    const found = await client.label.count({ where: { projectId, id: { in: labelIds } } });
    if (found !== new Set(labelIds).size) {
      throw new BadRequestException('Every label must belong to this task’s project');
    }
  }

  // ------------------------------------------------------------------- read

  /**
   * Locks the task row for the rest of the transaction and reads it fresh. Changes are worked out
   * from THIS copy, so two requests at the same moment can never both think they changed the
   * value (which would record, and announce, one change twice).
   */
  private async lockAndReload(
    tx: Prisma.TransactionClient,
    organizationId: string,
    taskId: string,
  ): Promise<TaskRow> {
    await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${taskId}::uuid AND "organizationId" = ${organizationId}::uuid FOR UPDATE`;
    const row = await tx.task.findFirst({
      where: { id: taskId, organizationId },
      include: taskInclude,
    });
    if (!row) throw new NotFoundException('Task not found');
    return row;
  }

  async list(
    ctx: OrgContext,
    projectId: string | undefined,
    query: ListTasksQuery,
  ): Promise<Paginated<TaskSummaryDto>> {
    if (projectId) await this.projects.findOrThrow(ctx.organizationId, projectId);

    const and: Prisma.TaskWhereInput[] = [];
    if (query.q) {
      const text = escapeLike(query.q);
      const or: Prisma.TaskWhereInput[] = [
        { title: { contains: text, mode: 'insensitive' } },
        { description: { contains: text, mode: 'insensitive' } },
      ];
      const byKey = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(query.q); // "WS-12"
      if (byKey) or.push({ number: Number(byKey[2]), project: { key: byKey[1]!.toUpperCase() } });
      and.push({ OR: or });
    }
    if (query.assignee === 'me') and.push({ assignees: { some: { userId: ctx.userId } } });
    else if (query.assignee === 'unassigned') and.push({ assignees: { none: {} } });
    else if (query.assignee) and.push({ assignees: { some: { userId: query.assignee } } });
    if (query.labelId) and.push({ labels: { some: { labelId: query.labelId } } });
    // "none" = backlog: in no open sprint. A sprint id = tasks that belong(ed) to that sprint.
    if (query.sprintId === 'none') and.push({ sprintTasks: { none: { isOpen: true } } });
    else if (query.sprintId) and.push({ sprintTasks: { some: { sprintId: query.sprintId } } });

    const dueFilter: Prisma.DateTimeNullableFilter = {};
    if (query.dueBefore) dueFilter.lte = fromDateStr(query.dueBefore) as Date;
    if (query.dueAfter) dueFilter.gte = fromDateStr(query.dueAfter) as Date;
    if (query.overdue) {
      dueFilter.lt = todayDate();
      and.push({ status: { notIn: CLOSED } });
    }

    const where: Prisma.TaskWhereInput = {
      organizationId: ctx.organizationId,
      ...(projectId ? { projectId } : query.projectId ? { projectId: query.projectId } : {}),
      // Across the whole organization, hide tasks of archived projects.
      // A workspace filter (used by sprint planning) narrows the same way.
      ...(projectId || query.projectId
        ? query.workspaceId
          ? { project: { workspaceId: query.workspaceId } }
          : {}
        : {
            project: {
              archivedAt: null,
              ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
            },
          }),
      ...(query.includeSubtasks ? {} : { parentTaskId: null }),
      ...(query.status ? { status: { in: query.status } } : {}),
      ...(query.priority ? { priority: { in: query.priority } } : {}),
      ...(Object.keys(dueFilter).length ? { dueDate: dueFilter } : {}),
      ...(and.length ? { AND: and } : {}),
    };

    const dir = query.order;
    const primary: Prisma.TaskOrderByWithRelationInput =
      query.sort === 'dueDate' ? { dueDate: { sort: dir, nulls: 'last' } } : { [query.sort]: dir };
    const orderBy: Prisma.TaskOrderByWithRelationInput[] =
      query.sort === 'position' || query.sort === 'number'
        ? [primary, { number: 'asc' }]
        : [primary, { position: 'asc' }, { number: 'asc' }];

    const [total, rows] = await Promise.all([
      this.prisma.task.count({ where }),
      this.prisma.task.findMany({
        where,
        orderBy,
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: taskInclude,
      }),
    ]);
    return { items: await this.summaries(rows), total, page: query.page, limit: query.limit };
  }

  async getDetail(organizationId: string, taskId: string): Promise<TaskDetailDto> {
    const row = await this.findRow(organizationId, taskId);
    const [subtaskRows, blockingRows, blockedByRows, creator, attachmentRows, linkRows] =
      await Promise.all([
        this.prisma.task.findMany({
          where: { parentTaskId: taskId, organizationId },
          orderBy: [{ position: 'asc' }, { number: 'asc' }],
          include: taskInclude,
        }),
        this.prisma.taskDependency.findMany({
          where: { dependsOnTaskId: taskId },
          include: {
            task: {
              select: {
                id: true,
                number: true,
                title: true,
                status: true,
                project: { select: { key: true } },
              },
            },
          },
        }),
        this.prisma.taskDependency.findMany({
          where: { taskId },
          include: {
            dependsOn: {
              select: {
                id: true,
                number: true,
                title: true,
                status: true,
                project: { select: { key: true } },
              },
            },
          },
        }),
        this.prisma.user.findUniqueOrThrow({
          where: { id: row.createdById },
          select: userRefSelect,
        }),
        this.prisma.attachment.findMany({
          where: { taskId, organizationId },
          orderBy: { createdAt: 'asc' },
          include: { uploadedBy: { select: userRefSelect } },
        }),
        this.prisma.taskGitHubLink.findMany({
          where: { taskId, organizationId },
          orderBy: { createdAt: 'asc' },
          include: { repository: { select: { fullName: true } } },
        }),
      ]);
    const ref = (t: {
      id: string;
      number: number;
      title: string;
      status: TaskStatus;
      project: { key: string };
    }): TaskRef => ({
      id: t.id,
      key: `${t.project.key}-${t.number}`,
      title: t.title,
      status: t.status,
    });
    const done = await this.completedSubtaskCounts([taskId]);
    return {
      ...this.toSummary(row, done.get(taskId) ?? 0),
      description: row.description,
      createdBy: toUserRef(creator),
      subtasks: await this.summaries(subtaskRows),
      blockedBy: blockedByRows.map((d) => ref(d.dependsOn)),
      blocking: blockingRows.map((d) => ref(d.task)),
      attachments: attachmentRows.map(toAttachmentDto),
      githubLinks: linkRows.map((l) => ({
        id: l.id,
        kind: l.kind,
        repository: l.repository.fullName,
        externalId: l.externalId,
        title: l.title,
        branchName: l.branchName,
        url: l.url,
        prState: l.prState,
      })),
    };
  }

  async history(organizationId: string, taskId: string): Promise<TaskHistoryDto[]> {
    await this.findRow(organizationId, taskId);
    const rows = await this.prisma.taskHistory.findMany({
      where: { taskId, organizationId },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { actor: { select: userRefSelect } },
    });
    return rows.map((h) => ({
      id: h.id,
      field: h.field,
      oldValue: h.oldValue,
      newValue: h.newValue,
      actor: h.actor ? toUserRef(h.actor) : null,
      createdAt: h.createdAt.toISOString(),
    }));
  }

  // ----------------------------------------------------------------- create

  /** The slot at the bottom of a column (tasks with the same status and the same parent). */
  private async bottomPosition(
    client: Prisma.TransactionClient | PrismaService,
    projectId: string,
    status: TaskStatus,
    parentTaskId: string | null,
    excludeTaskId?: string,
  ): Promise<number> {
    const agg = await client.task.aggregate({
      where: {
        projectId,
        status,
        parentTaskId,
        ...(excludeTaskId ? { id: { not: excludeTaskId } } : {}),
      },
      _max: { position: true },
    });
    return (agg._max.position ?? 0) + POSITION_GAP;
  }

  async create(ctx: OrgContext, projectId: string, input: CreateTaskInput): Promise<TaskDetailDto> {
    const project = await this.projects.findOrThrow(ctx.organizationId, projectId);
    this.projects.assertWritable(project);

    if (input.parentTaskId) {
      const parent = await this.prisma.task.findFirst({
        where: { id: input.parentTaskId, organizationId: ctx.organizationId, projectId },
      });
      if (!parent) throw new BadRequestException('Parent task not found in this project');
      if (parent.parentTaskId)
        throw new BadRequestException('A subtask cannot have its own subtasks');
    }
    const assigneeIds = [...new Set(input.assigneeIds ?? [])];
    const labelIds = [...new Set(input.labelIds ?? [])];
    await this.assertOrgMembers(ctx.organizationId, assigneeIds);
    await this.assertProjectLabels(projectId, labelIds);

    const status = input.status ?? 'TODO';
    const taskId = await this.prisma.$transaction(async (tx) => {
      // Atomic counter: concurrent creations can never get the same number.
      const { taskCounter, key } = await tx.project.update({
        where: { id: projectId },
        data: { taskCounter: { increment: 1 } },
        select: { taskCounter: true, key: true },
      });
      const position = await this.bottomPosition(tx, projectId, status, input.parentTaskId ?? null);
      const task = await tx.task.create({
        data: {
          organizationId: ctx.organizationId,
          projectId,
          number: taskCounter,
          title: input.title,
          description: input.description || null,
          status,
          priority: input.priority ?? 'MEDIUM',
          dueDate: fromDateStr(input.dueDate) ?? null,
          estimate: input.estimate ?? null,
          completedAt: status === 'COMPLETED' ? new Date() : null,
          position,
          parentTaskId: input.parentTaskId ?? null,
          createdById: ctx.userId,
          assignees: { create: assigneeIds.map((userId) => ({ userId })) },
          labels: { create: labelIds.map((labelId) => ({ labelId })) },
        },
      });
      await this.activity.record(
        {
          organizationId: ctx.organizationId,
          projectId,
          actorId: ctx.userId,
          type: input.parentTaskId ? 'subtask.created' : 'task.created',
          entityType: 'task',
          entityId: task.id,
          metadata: { key: `${key}-${taskCounter}`, title: task.title },
        },
        tx,
      );
      // Written in this same transaction: the task and its events exist together or not at all.
      const actor: ChangeActor = { organizationId: ctx.organizationId, userId: ctx.userId };
      const subject = { id: task.id, projectId, workspaceId: project.workspaceId };
      await this.events.created(tx, actor, subject);
      await this.events.assigned(tx, actor, subject, assigneeIds, 'created');
      return task.id;
    });
    return this.getDetail(ctx.organizationId, taskId);
  }

  // ----------------------------------------------------------------- update

  private async saveChanges(
    tx: Prisma.TransactionClient,
    ctx: ChangeActor,
    task: TaskRow,
    changes: Change[],
  ): Promise<Map<string, string>> {
    const historyIds = new Map<string, string>();
    if (changes.length === 0) return historyIds;
    const rows = await tx.taskHistory.createManyAndReturn({
      data: changes.map((c) => ({
        organizationId: ctx.organizationId,
        taskId: task.id,
        actorId: ctx.userId,
        field: c.field,
        oldValue: c.oldValue,
        newValue: c.newValue,
        workflowId: ctx.workflow?.workflowId ?? null,
        workflowExecutionId: ctx.workflow?.executionId ?? null,
      })),
      select: { id: true, field: true },
    });
    for (const r of rows) historyIds.set(r.field, r.id);
    const key = `${task.project.key}-${task.number}`;
    const status = changes.find((c) => c.field === 'status');
    if (status) {
      await this.events.statusChanged(
        tx,
        ctx,
        { id: task.id, projectId: task.projectId, workspaceId: task.project.workspaceId },
        {
          historyId: historyIds.get('status')!,
          from: status.oldValue as TaskStatus,
          to: status.newValue as TaskStatus,
        },
      );
      await this.activity.record(
        {
          organizationId: ctx.organizationId,
          projectId: task.projectId,
          actorId: ctx.userId,
          type: status.newValue === 'COMPLETED' ? 'task.completed' : 'task.status_changed',
          entityType: 'task',
          entityId: task.id,
          metadata: {
            key,
            title: task.title,
            from: status.oldValue,
            to: status.newValue,
            ...actorSourceMeta(ctx),
          },
        },
        tx,
      );
    }
    const others = changes.filter((c) => c.field !== 'status').map((c) => c.field);
    if (others.length) {
      await this.activity.record(
        {
          organizationId: ctx.organizationId,
          projectId: task.projectId,
          actorId: ctx.userId,
          type: 'task.updated',
          entityType: 'task',
          entityId: task.id,
          metadata: {
            key,
            title: task.title,
            fields: others,
            ...actorSourceMeta(ctx),
          },
        },
        tx,
      );
    }
    return historyIds;
  }

  /**
   * Completes a task on behalf of an integration, inside the caller's transaction (so it commits
   * or rolls back together with whatever the caller records). It goes through the same history,
   * activity, position and completedAt rules as a person's change. It is safe to call twice: the
   * task row is locked and re-read, and a task that is already finished (or in an archived
   * project) is left alone. Returns true only if THIS call changed the task.
   */
  async completeAsSystem(
    tx: Prisma.TransactionClient,
    actor: ChangeActor & { userId: null },
    taskId: string,
  ): Promise<boolean> {
    await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${taskId}::uuid AND "organizationId" = ${actor.organizationId}::uuid FOR UPDATE`;
    const task = await tx.task.findFirst({
      where: { id: taskId, organizationId: actor.organizationId },
      include: taskInclude,
    });
    if (!task || task.status === 'COMPLETED' || task.status === 'CANCELLED') return false;
    if (task.project.archivedAt) return false;
    const position = await this.bottomPosition(
      tx,
      task.projectId,
      'COMPLETED',
      task.parentTaskId,
      task.id,
    );
    await tx.task.update({
      where: { id: task.id },
      data: { status: 'COMPLETED', completedAt: new Date(), position },
    });
    await this.saveChanges(tx, actor, task, [
      { field: 'status', oldValue: task.status, newValue: 'COMPLETED' },
    ]);
    return true;
  }

  async update(ctx: OrgContext, taskId: string, input: UpdateTaskInput): Promise<TaskDetailDto> {
    await this.findWritable(ctx.organizationId, taskId); // 404 and archived-project checks
    await this.prisma.$transaction((tx) => this.applyUpdate(tx, ctx, taskId, input));
    return this.getDetail(ctx.organizationId, taskId);
  }

  private assertInScope(task: TaskRow, scope?: TaskScope): void {
    if (
      scope &&
      (task.projectId !== scope.projectId || task.project.workspaceId !== scope.workspaceId)
    ) {
      throw new ForbiddenException('The task is outside the workflow’s scope');
    }
  }

  /**
   * The one place a task's own fields change, for a person's edit and for a workflow action alike
   * (so a workflow can never skip a rule). It locks and re-reads the task, checks that the project
   * accepts changes and, for a workflow, that the task is inside the workflow's scope, then writes
   * the change with its history, activity and events. True only if something really changed.
   */
  private async applyUpdate(
    tx: Prisma.TransactionClient,
    actor: ChangeActor,
    taskId: string,
    input: UpdateTaskInput,
    scope?: TaskScope,
  ): Promise<boolean> {
    const task = await this.lockAndReload(tx, actor.organizationId, taskId);
    this.projects.assertWritable(task.project);
    this.assertInScope(task, scope);
    const changes: Change[] = [];
    const data: Prisma.TaskUncheckedUpdateInput = {};
    if (input.title !== undefined && input.title !== task.title) {
      data.title = input.title;
      changes.push({ field: 'title', oldValue: task.title, newValue: input.title });
    }
    if (input.description !== undefined && (input.description || null) !== task.description) {
      data.description = input.description || null;
      // The text itself can be long, so history only records that it changed.
      changes.push({ field: 'description', oldValue: null, newValue: 'updated' });
    }
    if (input.priority !== undefined && input.priority !== task.priority) {
      data.priority = input.priority;
      changes.push({ field: 'priority', oldValue: task.priority, newValue: input.priority });
    }
    if (input.dueDate !== undefined && input.dueDate !== toDateStr(task.dueDate)) {
      data.dueDate = fromDateStr(input.dueDate);
      changes.push({
        field: 'dueDate',
        oldValue: toDateStr(task.dueDate),
        newValue: input.dueDate,
      });
    }
    if (input.estimate !== undefined && input.estimate !== task.estimate) {
      data.estimate = input.estimate;
      changes.push({
        field: 'estimate',
        oldValue: task.estimate === null ? null : String(task.estimate),
        newValue: input.estimate === null ? null : String(input.estimate),
      });
    }
    if (input.status !== undefined && input.status !== task.status) {
      data.status = input.status;
      data.completedAt = input.status === 'COMPLETED' ? new Date() : null;
      changes.push({ field: 'status', oldValue: task.status, newValue: input.status });
      // A task that changes column goes to the bottom of its new column.
      data.position = await this.bottomPosition(
        tx,
        task.projectId,
        input.status,
        task.parentTaskId,
        task.id,
      );
    }
    if (Object.keys(data).length) await tx.task.update({ where: { id: task.id }, data });
    await this.saveChanges(tx, actor, task, changes);
    return changes.length > 0;
  }

  // ------------------------------------------- workflow entry points (inside a transaction)
  // A workflow action calls these with the run's transaction. They go through exactly the same
  // rules, history, activity and events as a person's change. Each returns true only if the task
  // really changed, so an action that finds nothing to do writes nothing and announces nothing.

  setStatusInTx(
    tx: Prisma.TransactionClient,
    actor: ChangeActor,
    taskId: string,
    status: TaskStatus,
    scope: TaskScope,
  ): Promise<boolean> {
    return this.applyUpdate(tx, actor, taskId, { status }, scope);
  }

  setPriorityInTx(
    tx: Prisma.TransactionClient,
    actor: ChangeActor,
    taskId: string,
    priority: UpdateTaskInput['priority'],
    scope: TaskScope,
  ): Promise<boolean> {
    return this.applyUpdate(tx, actor, taskId, { priority }, scope);
  }

  /** Adds one person to the assignees (the others stay). The person must be a member of the organization. */
  addAssigneeInTx(
    tx: Prisma.TransactionClient,
    actor: ChangeActor,
    taskId: string,
    userId: string,
    scope: TaskScope,
  ): Promise<boolean> {
    return this.applyAssignees(tx, actor, taskId, (current) => [...current, userId], scope);
  }

  /** Adds one label (the others stay). The label must belong to the task's project. */
  addLabelInTx(
    tx: Prisma.TransactionClient,
    actor: ChangeActor,
    taskId: string,
    labelId: string,
    scope: TaskScope,
  ): Promise<boolean> {
    return this.applyLabels(tx, actor, taskId, (current) => [...current, labelId], scope);
  }

  /** Drag-and-drop: change column and/or order. The server decides the exact position. */
  async move(ctx: OrgContext, taskId: string, input: MoveTaskInput): Promise<TaskDetailDto> {
    const task = await this.findWritable(ctx.organizationId, taskId);

    const column = await this.prisma.task.findMany({
      where: {
        projectId: task.projectId,
        organizationId: ctx.organizationId,
        status: input.status,
        parentTaskId: task.parentTaskId,
        id: { not: task.id },
      },
      orderBy: [{ position: 'asc' }, { number: 'asc' }],
      select: { id: true, position: true },
    });

    let result;
    try {
      result = computePosition(column, task.id, input.afterTaskId, input.beforeTaskId);
    } catch {
      throw new BadRequestException(
        'The neighbouring task is not in that column. Refresh the board and try again.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const fresh = await this.lockAndReload(tx, ctx.organizationId, taskId);
      const statusChange = input.status !== fresh.status;
      const data: Prisma.TaskUncheckedUpdateInput = { status: input.status };
      if (statusChange) data.completedAt = input.status === 'COMPLETED' ? new Date() : null;

      if (result.kind === 'position') {
        data.position = result.value;
      } else {
        // No room left between neighbours: renumber the whole column, with this task in its new spot.
        const orderedIds = result.orderedIds;
        for (let i = 0; i < orderedIds.length; i++) {
          const id = orderedIds[i]!;
          if (id === task.id) data.position = (i + 1) * POSITION_GAP;
          else await tx.task.update({ where: { id }, data: { position: (i + 1) * POSITION_GAP } });
        }
      }
      await tx.task.update({ where: { id: task.id }, data });
      if (statusChange) {
        await this.saveChanges(tx, ctx, fresh, [
          { field: 'status', oldValue: fresh.status, newValue: input.status },
        ]);
      }
    });
    return this.getDetail(ctx.organizationId, taskId);
  }

  // ----------------------------------------------------------------- delete

  /** Allowed for project managers (and up) and for the person who created the task. */
  async remove(ctx: OrgContext, taskId: string): Promise<void> {
    const task = await this.findWritable(ctx.organizationId, taskId);
    if (
      !roleHasPermission(ctx.role, Permission.PROJECT_MANAGE) &&
      task.createdById !== ctx.userId
    ) {
      throw new ForbiddenException('Only the task’s creator or a project manager can delete it');
    }
    // Remember the stored files of this task and its subtasks; the database rows disappear with
    // the cascade, so the files must be removed from storage afterwards or they would be orphaned.
    const storedFiles = await this.prisma.attachment.findMany({
      where: { OR: [{ taskId: task.id }, { task: { parentTaskId: task.id } }] },
      select: { storageKey: true },
    });
    await this.prisma.$transaction(async (tx) => {
      await tx.task.delete({ where: { id: task.id } }); // also deletes its subtasks, comments and history
      await this.activity.record(
        {
          organizationId: ctx.organizationId,
          projectId: task.projectId,
          actorId: ctx.userId,
          type: 'task.deleted',
          entityType: 'task',
          entityId: task.id,
          metadata: {
            key: `${task.project.key}-${task.number}`,
            title: task.title,
            subtasksDeleted: task._count.subtasks,
          },
        },
        tx,
      );
    });
    await this.storage.deleteMany(storedFiles.map((f) => f.storageKey));
  }

  // ------------------------------------------------- assignees and labels

  async setAssignees(ctx: OrgContext, taskId: string, userIds: string[]): Promise<TaskDetailDto> {
    await this.findWritable(ctx.organizationId, taskId); // 404 and archived-project checks
    const wanted = [...new Set(userIds)];
    await this.assertOrgMembers(ctx.organizationId, wanted);
    await this.prisma.$transaction((tx) => this.applyAssignees(tx, ctx, taskId, () => wanted));
    return this.getDetail(ctx.organizationId, taskId);
  }

  /**
   * Changes the assignees to `next(current list)`, for a person and for a workflow alike. Works from
   * the locked, fresh list: only people really added or removed count, and only newly added people
   * are announced. Newly added people must belong to the organization. True only if something changed.
   */
  private async applyAssignees(
    tx: Prisma.TransactionClient,
    actor: ChangeActor,
    taskId: string,
    next: (current: string[]) => string[],
    scope?: TaskScope,
  ): Promise<boolean> {
    const fresh = await this.lockAndReload(tx, actor.organizationId, taskId);
    this.projects.assertWritable(fresh.project);
    this.assertInScope(fresh, scope);
    const before = fresh.assignees.map((a) => a.userId);
    const wanted = [...new Set(next(before))];
    const added = wanted.filter((id) => !before.includes(id));
    const removed = before.filter((id) => !wanted.includes(id));
    if (!added.length && !removed.length) return false;
    await this.assertOrgMembers(actor.organizationId, added, tx);

    const names = async (ids: string[]) =>
      ids.length
        ? (await tx.user.findMany({ where: { id: { in: ids } }, select: { name: true } }))
            .map((u) => u.name)
            .sort()
            .join(', ')
        : null;
    const oldNames = await names(before);
    const newNames = await names(wanted);
    if (removed.length)
      await tx.taskAssignee.deleteMany({ where: { taskId, userId: { in: removed } } });
    if (added.length)
      await tx.taskAssignee.createMany({ data: added.map((userId) => ({ taskId, userId })) });
    const historyIds = await this.saveChanges(tx, actor, fresh, [
      { field: 'assignees', oldValue: oldNames, newValue: newNames },
    ]);
    if (added.length) {
      // Only people who were newly added count; removing someone is not an assignment.
      await this.events.assigned(
        tx,
        actor,
        { id: fresh.id, projectId: fresh.projectId, workspaceId: fresh.project.workspaceId },
        added,
        historyIds.get('assignees')!,
      );
      await this.activity.record(
        {
          organizationId: actor.organizationId,
          projectId: fresh.projectId,
          actorId: actor.userId,
          type: 'task.assigned',
          entityType: 'task',
          entityId: fresh.id,
          metadata: {
            key: `${fresh.project.key}-${fresh.number}`,
            title: fresh.title,
            userIds: added,
            ...actorSourceMeta(actor),
          },
        },
        tx,
      );
    }
    return true;
  }

  async setLabels(ctx: OrgContext, taskId: string, labelIds: string[]): Promise<TaskDetailDto> {
    const task = await this.findWritable(ctx.organizationId, taskId);
    const wanted = [...new Set(labelIds)];
    await this.assertProjectLabels(task.projectId, wanted);
    await this.prisma.$transaction((tx) => this.applyLabels(tx, ctx, taskId, () => wanted));
    return this.getDetail(ctx.organizationId, taskId);
  }

  /** Changes the labels to `next(current list)`, for a person and for a workflow alike. */
  private async applyLabels(
    tx: Prisma.TransactionClient,
    actor: ChangeActor,
    taskId: string,
    next: (current: string[]) => string[],
    scope?: TaskScope,
  ): Promise<boolean> {
    const fresh = await this.lockAndReload(tx, actor.organizationId, taskId);
    this.projects.assertWritable(fresh.project);
    this.assertInScope(fresh, scope);
    const before = fresh.labels.map((l) => l.labelId);
    const wanted = [...new Set(next(before))];
    const added = wanted.filter((id) => !before.includes(id));
    const removed = before.filter((id) => !wanted.includes(id));
    if (!added.length && !removed.length) return false;
    await this.assertProjectLabels(fresh.projectId, added, tx);

    const names = async (ids: string[]) =>
      ids.length
        ? (await tx.label.findMany({ where: { id: { in: ids } }, select: { name: true } }))
            .map((l) => l.name)
            .sort()
            .join(', ')
        : null;
    const oldNames = await names(before);
    const newNames = await names(wanted);
    if (removed.length)
      await tx.taskLabel.deleteMany({ where: { taskId, labelId: { in: removed } } });
    if (added.length)
      await tx.taskLabel.createMany({ data: added.map((labelId) => ({ taskId, labelId })) });
    await this.saveChanges(tx, actor, fresh, [
      { field: 'labels', oldValue: oldNames, newValue: newNames },
    ]);
    return true;
  }

  // ----------------------------------------------------------- dependencies

  /**
   * "taskId is blocked by dependsOnTaskId". Both must be in the same project, and the link must
   * not create a loop (A blocked by B blocked by A would never finish).
   */
  async addDependency(
    ctx: OrgContext,
    taskId: string,
    dependsOnTaskId: string,
  ): Promise<TaskDetailDto> {
    const task = await this.findWritable(ctx.organizationId, taskId);
    if (dependsOnTaskId === taskId) throw new BadRequestException('A task cannot depend on itself');

    const other = await this.prisma.task.findFirst({
      where: { id: dependsOnTaskId, organizationId: ctx.organizationId, projectId: task.projectId },
      include: { project: { select: { key: true } } },
    });
    if (!other) throw new BadRequestException('The blocking task must be in the same project');

    const exists = await this.prisma.taskDependency.findUnique({
      where: { taskId_dependsOnTaskId: { taskId, dependsOnTaskId } },
    });
    if (exists) throw new ConflictException('This dependency already exists');

    // Loop check: follow "is blocked by" links starting from the blocker; reaching this task means a loop.
    const seen = new Set<string>([dependsOnTaskId]);
    let frontier = [dependsOnTaskId];
    while (frontier.length && seen.size < 2000) {
      const links = await this.prisma.taskDependency.findMany({
        where: { taskId: { in: frontier } },
        select: { dependsOnTaskId: true },
      });
      frontier = [];
      for (const link of links) {
        if (link.dependsOnTaskId === taskId) {
          throw new ConflictException('This would create a circular dependency');
        }
        if (!seen.has(link.dependsOnTaskId)) {
          seen.add(link.dependsOnTaskId);
          frontier.push(link.dependsOnTaskId);
        }
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.taskDependency.create({ data: { taskId, dependsOnTaskId } });
      await this.saveChanges(tx, ctx, task, [
        {
          field: 'dependency',
          oldValue: null,
          newValue: `blocked by ${other.project.key}-${other.number}`,
        },
      ]);
    });
    return this.getDetail(ctx.organizationId, taskId);
  }

  async removeDependency(
    ctx: OrgContext,
    taskId: string,
    dependsOnTaskId: string,
  ): Promise<TaskDetailDto> {
    const task = await this.findWritable(ctx.organizationId, taskId);
    const removed = await this.prisma.taskDependency.deleteMany({
      where: { taskId, dependsOnTaskId },
    });
    if (removed.count === 0) throw new NotFoundException('Dependency not found');
    await this.prisma.$transaction(async (tx) => {
      await this.saveChanges(tx, ctx, task, [
        { field: 'dependency', oldValue: 'blocked by another task', newValue: null },
      ]);
    });
    return this.getDetail(ctx.organizationId, taskId);
  }
}
