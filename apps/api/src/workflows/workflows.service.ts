import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type Workflow, type WorkflowExecution } from '@worksync/database';
import {
  parseWorkflowDefinition,
  taskEventPayloadSchemaV1,
  workflowCoversProject,
  workflowDefinitionSchemaV1,
  WORKFLOW_SCHEMA_VERSION,
  type CreateWorkflowInput,
  type ListExecutionsQuery,
  type ListWorkflowsQuery,
  type UpdateWorkflowInput,
  type WorkflowAction,
  type WorkflowCondition,
  type WorkflowDto,
  type WorkflowExecutionDetailDto,
  type WorkflowExecutionDto,
  type WorkflowExecutionLogDto,
  type WorkflowTrigger,
} from '@worksync/shared';
import { randomUUID } from 'node:crypto';
import type { OrgContext } from '../common/authenticated-request';
import { AuditService } from '../common/audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from '../queue/outbox.service';
import { WorkflowDefinitionChecker, type DefinitionIssue } from './definition-checks';
import { WORKFLOW_EXECUTION_RUN } from './workflow-constants';

type Tx = Prisma.TransactionClient;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export const toWorkflowDto = (w: Workflow): WorkflowDto => ({
  id: w.id,
  name: w.name,
  description: w.description,
  workspaceId: w.workspaceId,
  projectId: w.projectId,
  enabled: w.enabled,
  schemaVersion: w.schemaVersion,
  version: w.version,
  trigger: w.trigger as unknown as WorkflowTrigger,
  conditions: w.conditions as unknown as WorkflowCondition[],
  actions: w.actions as unknown as WorkflowAction[],
  createdById: w.createdById,
  updatedById: w.updatedById,
  createdAt: w.createdAt.toISOString(),
  updatedAt: w.updatedAt.toISOString(),
  archivedAt: w.archivedAt?.toISOString() ?? null,
});

const asId = (v: unknown): string | null => (typeof v === 'string' ? v : null);
export const toExecutionDto = (e: WorkflowExecution): WorkflowExecutionDto => {
  const ctx = (e.context ?? {}) as Record<string, unknown>;
  return {
    id: e.id,
    workflowId: e.workflowId,
    workflowName: e.workflowName,
    workflowVersion: e.workflowVersion,
    eventType: e.eventType,
    status: e.status,
    attempts: e.attempts,
    nextStep: e.nextStep,
    depth: e.depth,
    error: e.error,
    taskId: asId(ctx.taskId),
    projectId: asId(ctx.projectId),
    createdAt: e.createdAt.toISOString(),
    startedAt: e.startedAt?.toISOString() ?? null,
    finishedAt: e.finishedAt?.toISOString() ?? null,
  };
};

const invalid = (issues: DefinitionIssue[]) =>
  new BadRequestException({
    message: 'The workflow has problems that must be fixed first',
    details: issues,
  });

/** Workflow management (Phase 10, slice 6). Permissions are decided by the controller. */
@Injectable()
export class WorkflowsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly checker: WorkflowDefinitionChecker,
  ) {}

  // ------------------------------------------------------------------ reading

  async list(ctx: OrgContext, q: ListWorkflowsQuery) {
    const rows = await this.prisma.workflow.findMany({
      where: {
        organizationId: ctx.organizationId,
        workspaceId: q.workspaceId,
        projectId: q.projectId,
        enabled: q.enabled === undefined ? undefined : q.enabled === 'true',
        archivedAt: q.archived === 'true' ? { not: null } : null,
        id: q.after ? { lt: q.after } : undefined,
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    return {
      workflows: page.map(toWorkflowDto),
      nextCursor: rows.length > q.limit ? page[page.length - 1]!.id : null,
    };
  }

  async get(ctx: OrgContext, id: string): Promise<WorkflowDto> {
    return toWorkflowDto(await this.find(this.prisma, ctx.organizationId, id));
  }

  private async find(
    db: Tx | PrismaService,
    organizationId: string,
    id: string,
  ): Promise<Workflow> {
    const row = await db.workflow.findFirst({ where: { id, organizationId } });
    if (!row) throw new NotFoundException('Workflow not found');
    return row;
  }

  // ------------------------------------------------------------------ writing

  async create(ctx: OrgContext, input: CreateWorkflowInput, ip?: string): Promise<WorkflowDto> {
    const { organizationId } = ctx;
    const workspace = await this.prisma.workspace.findFirst({
      where: { id: input.workspaceId, organizationId },
      select: { id: true },
    });
    if (!workspace) throw new NotFoundException('Workspace not found');
    if (input.projectId) {
      const project = await this.prisma.project.findFirst({
        where: { id: input.projectId, organizationId, workspaceId: input.workspaceId },
        select: { archivedAt: true },
      });
      if (!project) throw new NotFoundException('Project not found');
      if (project.archivedAt) throw new ConflictException('The project is archived');
    }
    const issues = await this.checker.check(
      organizationId,
      { workspaceId: input.workspaceId, projectId: input.projectId ?? null },
      { trigger: input.trigger, conditions: input.conditions, actions: input.actions },
    );
    if (issues.length) throw invalid(issues);

    const row = await this.prisma.workflow.create({
      data: {
        organizationId,
        workspaceId: input.workspaceId,
        projectId: input.projectId ?? null,
        name: input.name,
        description: input.description || null,
        enabled: input.enabled,
        schemaVersion: WORKFLOW_SCHEMA_VERSION,
        triggerType: input.trigger.type,
        trigger: input.trigger as unknown as Prisma.InputJsonValue,
        conditions: input.conditions as unknown as Prisma.InputJsonValue,
        actions: input.actions as unknown as Prisma.InputJsonValue,
        createdById: ctx.userId,
      },
    });
    await this.audit.record({
      action: 'workflow.created',
      actorId: ctx.userId,
      organizationId,
      targetType: 'workflow',
      targetId: row.id,
      ip,
      metadata: { enabled: row.enabled, projectId: row.projectId },
    });
    return toWorkflowDto(row);
  }

  async update(ctx: OrgContext, id: string, input: UpdateWorkflowInput, ip?: string) {
    const { organizationId } = ctx;
    const { before, after } = await this.prisma.$transaction(async (tx) => {
      const before = await this.lock(tx, organizationId, id);
      if (before.archivedAt) throw new ConflictException('An archived workflow cannot be changed');

      const stored = parseWorkflowDefinition(before.schemaVersion, {
        trigger: before.trigger,
        conditions: before.conditions,
        actions: before.actions,
      });
      const touchesDefinition =
        input.trigger !== undefined ||
        input.conditions !== undefined ||
        input.actions !== undefined;
      const definition = {
        trigger: input.trigger ?? before.trigger,
        conditions: input.conditions ?? before.conditions,
        actions: input.actions ?? before.actions,
      };
      const enabling = input.enabled === true && !before.enabled;
      // A definition is checked whenever it changes and whenever the workflow is switched on.
      if (touchesDefinition || enabling) {
        const parsed = workflowDefinitionSchemaV1.safeParse(definition);
        if (!parsed.success) {
          throw invalid(
            parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          );
        }
        const issues = await this.checker.check(
          organizationId,
          { workspaceId: before.workspaceId, projectId: before.projectId },
          parsed.data,
        );
        if (issues.length) throw invalid(issues);
      } else if (!stored.ok && input.enabled === true) {
        throw invalid([{ path: '', message: stored.error }]);
      }
      if (enabling && before.projectId) {
        const project = await tx.project.findFirst({
          where: { id: before.projectId, organizationId },
          select: { archivedAt: true },
        });
        if (project?.archivedAt) throw new ConflictException('The project is archived');
      }

      const definitionChanged =
        touchesDefinition &&
        (!same(definition.trigger, before.trigger) ||
          !same(definition.conditions, before.conditions) ||
          !same(definition.actions, before.actions));
      const after = await tx.workflow.update({
        where: { id },
        data: {
          name: input.name,
          description: input.description === undefined ? undefined : input.description || null,
          enabled: input.enabled,
          ...(touchesDefinition && {
            triggerType: (definition.trigger as WorkflowTrigger).type,
            trigger: definition.trigger as Prisma.InputJsonValue,
            conditions: definition.conditions as Prisma.InputJsonValue,
            actions: definition.actions as Prisma.InputJsonValue,
          }),
          version: definitionChanged ? { increment: 1 } : undefined,
          updatedById: ctx.userId,
        },
      });
      return { before, after };
    });

    if (before.enabled !== after.enabled) {
      await this.audit.record({
        action: after.enabled ? 'workflow.enabled' : 'workflow.disabled',
        actorId: ctx.userId,
        organizationId,
        targetType: 'workflow',
        targetId: id,
        ip,
      });
    }
    const fields = (['name', 'description', 'trigger', 'conditions', 'actions'] as const).filter(
      (f) => !same(before[f], after[f]),
    );
    if (fields.length) {
      await this.audit.record({
        action: 'workflow.updated',
        actorId: ctx.userId,
        organizationId,
        targetType: 'workflow',
        targetId: id,
        ip,
        metadata: { fields, version: after.version },
      });
    }
    return toWorkflowDto(after);
  }

  /** Archiving is one-way and keeps every execution. Repeating it changes nothing. */
  async archive(ctx: OrgContext, id: string, ip?: string): Promise<WorkflowDto> {
    const { organizationId } = ctx;
    const { row, already } = await this.prisma.$transaction(async (tx) => {
      const current = await this.lock(tx, organizationId, id);
      if (current.archivedAt) return { row: current, already: true };
      const row = await tx.workflow.update({
        where: { id },
        data: {
          enabled: false,
          archivedAt: new Date(),
          archivedById: ctx.userId,
          updatedById: ctx.userId,
        },
      });
      return { row, already: false };
    });
    if (!already) {
      await this.audit.record({
        action: 'workflow.archived',
        actorId: ctx.userId,
        organizationId,
        targetType: 'workflow',
        targetId: id,
        ip,
      });
    }
    return toWorkflowDto(row);
  }

  private async lock(tx: Tx, organizationId: string, id: string): Promise<Workflow> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "workflows" WHERE "id" = ${id}::uuid AND "organizationId" = ${organizationId}::uuid FOR UPDATE`;
    if (!locked.length) throw new NotFoundException('Workflow not found');
    return this.find(tx, organizationId, id);
  }

  // --------------------------------------------------------------- executions

  async listExecutions(ctx: OrgContext, workflowId: string, q: ListExecutionsQuery) {
    await this.find(this.prisma, ctx.organizationId, workflowId); // archived ones keep their history
    const rows = await this.prisma.workflowExecution.findMany({
      where: {
        organizationId: ctx.organizationId,
        workflowId,
        status: q.status,
        id: q.before ? { lt: q.before } : undefined,
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    return {
      executions: page.map(toExecutionDto),
      nextCursor: rows.length > q.limit ? page[page.length - 1]!.id : null,
    };
  }

  async getExecution(
    ctx: OrgContext,
    workflowId: string,
    executionId: string,
  ): Promise<WorkflowExecutionDetailDto> {
    const workflow = await this.find(this.prisma, ctx.organizationId, workflowId);
    const ex = await this.prisma.workflowExecution.findFirst({
      where: { id: executionId, workflowId, organizationId: ctx.organizationId },
    });
    if (!ex) throw new NotFoundException('Execution not found');
    const logs = await this.prisma.workflowExecutionLog.findMany({
      where: { executionId, organizationId: ctx.organizationId },
      orderBy: [{ stepIndex: 'asc' }, { attempt: 'asc' }, { id: 'asc' }],
    });
    const def = (ex.definition ?? {}) as Record<string, unknown>;
    return {
      execution: toExecutionDto(ex),
      definition: {
        schemaVersion: workflow.schemaVersion,
        trigger: def.trigger,
        conditions: (def.conditions as unknown[]) ?? [],
        actions: (def.actions as unknown[]) ?? [],
      },
      logs: logs.map((l): WorkflowExecutionLogDto => ({
        id: l.id,
        stepIndex: l.stepIndex,
        attempt: l.attempt,
        actionType: l.actionType as WorkflowExecutionLogDto['actionType'],
        status: l.status,
        targetType: l.targetType,
        targetId: l.targetId,
        outcome: (l.outcome as Record<string, unknown> | null) ?? null,
        error: l.error,
        createdAt: l.createdAt.toISOString(),
      })),
      retryable: ex.status === 'FAILED' && workflow.enabled && !workflow.archivedAt,
    };
  }

  /**
   * Manual retry of a FAILED run. Everything is re-checked as it is NOW (workflow, scope,
   * project, task), then the run goes back to QUEUED at the step that failed and one message is
   * stored for the worker. Steps that already succeeded are never run again: the run keeps
   * its step counter, and its comments/changes are protected by their step keys as well.
   */
  async retry(ctx: OrgContext, workflowId: string, executionId: string, ip?: string) {
    const { organizationId } = ctx;
    const updated = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "workflow_executions"
        WHERE "id" = ${executionId}::uuid AND "workflowId" = ${workflowId}::uuid
          AND "organizationId" = ${organizationId}::uuid FOR UPDATE`;
      if (!locked.length) throw new NotFoundException('Execution not found');
      const ex = await tx.workflowExecution.findUniqueOrThrow({ where: { id: executionId } });
      if (ex.status !== 'FAILED') {
        throw new ConflictException('Only failed runs can be retried');
      }
      await this.assertStillRunnable(tx, organizationId, ex);

      const row = await tx.workflowExecution.update({
        where: { id: executionId },
        data: { status: 'QUEUED', error: null, finishedAt: null },
      });
      await this.outbox.add(tx, {
        organizationId,
        type: WORKFLOW_EXECUTION_RUN,
        payload: { executionId, workflowId },
        dedupeKey: `${WORKFLOW_EXECUTION_RUN}:${executionId}:retry:${randomUUID()}`,
      });
      return row;
    });
    await this.audit.record({
      action: 'workflow.execution_retried',
      actorId: ctx.userId,
      organizationId,
      targetType: 'workflow_execution',
      targetId: executionId,
      ip,
      metadata: { workflowId, resumeAtStep: updated.nextStep },
    });
    return toExecutionDto(updated);
  }

  private async assertStillRunnable(tx: Tx, organizationId: string, ex: WorkflowExecution) {
    const workflow = await tx.workflow.findFirst({ where: { id: ex.workflowId, organizationId } });
    if (!workflow) throw new ConflictException('The workflow no longer exists');
    if (workflow.archivedAt) throw new ConflictException('The workflow is archived');
    if (!workflow.enabled) throw new ConflictException('Switch the workflow on before retrying');

    const snapshot = ex.definition as Record<string, unknown>;
    const def = parseWorkflowDefinition(workflow.schemaVersion, {
      trigger: snapshot.trigger,
      conditions: snapshot.conditions,
      actions: snapshot.actions,
    });
    if (!def.ok) throw new ConflictException('This run’s saved definition can no longer be read');
    if (ex.nextStep >= def.definition.actions.length) {
      throw new ConflictException('This run has no step left to retry');
    }
    const event = taskEventPayloadSchemaV1.safeParse(ex.context);
    if (!event.success || event.data.organizationId !== organizationId) {
      throw new ConflictException('This run’s saved event can no longer be read');
    }
    const project = await tx.project.findFirst({
      where: { id: event.data.projectId, organizationId },
      select: { id: true, workspaceId: true, archivedAt: true },
    });
    if (!project) throw new ConflictException('The project no longer exists');
    if (project.archivedAt) throw new ConflictException('The project is archived');
    if (
      !workflowCoversProject(
        { workspaceId: workflow.workspaceId, projectId: workflow.projectId },
        project,
      )
    ) {
      throw new ConflictException('The task is outside the workflow’s scope');
    }
    const task = await tx.task.findFirst({
      where: { id: event.data.taskId, organizationId, projectId: project.id },
      select: { id: true },
    });
    if (!task) throw new ConflictException('The task no longer exists');
  }
}
