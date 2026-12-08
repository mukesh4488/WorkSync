import { Injectable, Logger } from '@nestjs/common';
import type { Prisma, WorkflowExecution } from '@worksync/database';
import {
  parseWorkflowDefinition,
  taskEventPayloadSchemaV1,
  workflowCoversProject,
  workflowStepKey,
  type TaskEventPayload,
  type WorkflowDefinition,
} from '@worksync/shared';
import { UnrecoverableError } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { randomUUID } from 'node:crypto';
import {
  NOTIFY_WORKFLOW_FAILED,
  type NotifyWorkflowFailedPayload,
} from '../notifications/notification-events';
import type { OutboxFence, OutboxMessage } from '../queue/outbox-handlers';
import { OutboxService } from '../queue/outbox.service';
import { QueueConfig } from '../queue/queue.config';
import { OrgChangeRelay } from '../realtime/org-change-relay';
import { PermanentActionError, WorkflowActionRegistry, type ActionResult } from './action-registry';
import { evaluateConditions } from './conditions';
import type { WorkflowExecutionRunPayload } from './workflow-constants';

const MAX_ERROR_LENGTH = 300;
const MAX_OUTCOME_LENGTH = 2000;
/** One run holds one database transaction (at most 10 quick steps), so allow it some time. */
const RUN_TRANSACTION = { timeout: 60_000, maxWait: 10_000 } as const;

export type RunOutcome =
  | { kind: 'succeeded' }
  | { kind: 'skipped'; reason: string }
  | { kind: 'failed'; error: string }
  /** A step failed in a way worth retrying: progress is saved and the job should try again. */
  | { kind: 'retry'; error: string }
  /** Another worker holds this execution right now. */
  | { kind: 'busy' }
  /** The execution (or its workflow) was deleted. */
  | { kind: 'gone' }
  /** Already SUCCEEDED, SKIPPED or FAILED: nothing to do (a FAILED run waits for a manual retry). */
  | { kind: 'already_final'; status: string };

const safeError = (error: unknown): string =>
  error instanceof PermanentActionError
    ? error.message.slice(0, MAX_ERROR_LENGTH)
    : `Unexpected error (${error instanceof Error ? error.name : 'unknown'})`;

/** Keeps what a log line stores small, plain and JSON-only. */
function safeOutcome(result: ActionResult | void): Prisma.InputJsonValue | undefined {
  const outcome = result?.outcome;
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return undefined;
  try {
    const text = JSON.stringify(outcome);
    if (text.length > MAX_OUTCOME_LENGTH) return { truncated: true };
    return JSON.parse(text) as Prisma.InputJsonValue;
  } catch {
    return undefined;
  }
}

/**
 * Runs one workflow execution: checks scope, evaluates the conditions, then performs the actions
 * in order, one log line per attempt (ADR-031).
 *
 * The whole run is ONE database transaction that holds a lock on the execution row
 * (`FOR UPDATE SKIP LOCKED`), so two workers can never run the same execution at once. Each
 * action runs inside a savepoint: if it fails, only that action is undone; the steps before it, their
 * log lines and the step counter are kept and saved. The action's own changes, its log line and the
 * advanced step counter are committed together, so a crash at any moment leaves either all of a
 * step or none of it. The last statement of the transaction is the fence: a run that no longer owns
 * its outbox message commits nothing. A step that succeeded is never run again.
 */
@Injectable()
export class WorkflowRunner {
  private readonly log = new Logger(WorkflowRunner.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly actions: WorkflowActionRegistry,
    private readonly queue: QueueConfig,
    private readonly relay: OrgChangeRelay,
    private readonly outbox: OutboxService,
  ) {}

  /** The outbox handler. Throws only when the job should be tried again. */
  async handle(message: OutboxMessage): Promise<RunOutcome> {
    const p = message.payload as Partial<WorkflowExecutionRunPayload> | null;
    if (!p || typeof p.executionId !== 'string' || typeof p.workflowId !== 'string') {
      throw new UnrecoverableError('Not a valid workflow execution message');
    }
    const outcome = await this.run(
      message.organizationId,
      p.executionId,
      p.workflowId,
      message.attempt,
      message.fence,
    );
    if (outcome.kind === 'retry') throw new Error(outcome.error); // the queue retries with backoff
    return outcome;
  }

  async run(
    organizationId: string,
    executionId: string,
    workflowId: string,
    messageAttempt: number,
    fence?: OutboxFence,
  ): Promise<RunOutcome> {
    const touched = new Map<string, string>(); // task id -> project id, for refresh hints
    const outcome = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "workflow_executions"
        WHERE "id" = ${executionId}::uuid AND "organizationId" = ${organizationId}::uuid
        FOR UPDATE SKIP LOCKED`;
      if (locked.length === 0) {
        const exists = await tx.workflowExecution.count({
          where: { id: executionId, organizationId },
        });
        return (exists ? { kind: 'busy' } : { kind: 'gone' }) as RunOutcome;
      }
      const execution = await tx.workflowExecution.findUniqueOrThrow({
        where: { id: executionId },
      });
      if (execution.workflowId !== workflowId) {
        throw new UnrecoverableError('The message names a different workflow than its execution');
      }
      const result = await this.execute(tx, execution, messageAttempt, touched);
      // The last statement before the commit (ADR-040): a run that no longer owns the outbox message
      // rolls back the whole run, the step log and the status change included.
      await fence?.assertOwned(tx);
      return result;
    }, RUN_TRANSACTION);
    await this.announce(organizationId, touched);
    if (outcome.kind === 'busy') this.log.debug(`Execution ${executionId} is running elsewhere`);
    return outcome;
  }

  // -------------------------------------------------------------------- the run

  private async execute(
    tx: Prisma.TransactionClient,
    ex: WorkflowExecution,
    messageAttempt: number,
    touched: Map<string, string>,
  ): Promise<RunOutcome> {
    if (ex.status === 'SUCCEEDED' || ex.status === 'SKIPPED' || ex.status === 'FAILED') {
      return { kind: 'already_final', status: ex.status };
    }
    // QUEUED is the normal case. RUNNING can only be seen if a run was interrupted (we hold the
    // lock, so nobody else is running it): it is simply continued.
    const attempt = ex.attempts + 1;
    await tx.workflowExecution.update({
      where: { id: ex.id },
      data: { status: 'RUNNING', attempts: attempt, startedAt: ex.startedAt ?? new Date() },
    });

    const { schemaVersion, ...rest } = (ex.definition ?? {}) as { schemaVersion?: number };
    const parsed = parseWorkflowDefinition(schemaVersion ?? 0, rest);
    const event = taskEventPayloadSchemaV1.safeParse(ex.context);
    if (!parsed.ok || !event.success) {
      return this.finish(tx, ex, 'FAILED', 'The saved workflow run is damaged or unsupported');
    }
    const definition = parsed.definition;
    if (ex.nextStep > definition.actions.length) {
      return this.finish(tx, ex, 'FAILED', 'The run is in an impossible state');
    }

    const scope = await this.checkScope(tx, ex, event.data);
    if ('outcome' in scope) return this.finish(tx, ex, scope.outcome, scope.reason);

    // Conditions are judged once, before the first action. After that the task may have been
    // changed by this very workflow, so a resumed run does not judge it again.
    if (ex.nextStep === 0) {
      const verdict = evaluateConditions(definition.conditions, scope.facts);
      if (!verdict.ok) {
        return this.finish(tx, ex, 'SKIPPED', `Condition not met: ${verdict.failed}`);
      }
    }

    return this.runSteps(tx, ex, definition, event.data, attempt, messageAttempt, touched);
  }

  /** Is this run still allowed to act, on a task that is really in the workflow's scope? */
  private async checkScope(
    tx: Prisma.TransactionClient,
    ex: WorkflowExecution,
    event: TaskEventPayload,
  ) {
    type Denied = { outcome: 'FAILED' | 'SKIPPED'; reason: string };
    const deny = (outcome: Denied['outcome'], reason: string): Denied => ({ outcome, reason });

    if (event.organizationId !== ex.organizationId) {
      return deny('FAILED', 'The event belongs to another organization');
    }
    const workflow = await tx.workflow.findFirst({
      where: { id: ex.workflowId, organizationId: ex.organizationId },
    });
    if (!workflow) return deny('FAILED', 'The workflow no longer exists');
    const project = await tx.project.findFirst({
      where: { id: event.projectId, organizationId: ex.organizationId },
      select: { id: true, workspaceId: true, archivedAt: true },
    });
    if (!project) return deny('SKIPPED', 'The project no longer exists');
    if (
      project.workspaceId !== event.workspaceId ||
      !workflowCoversProject(
        { workspaceId: workflow.workspaceId, projectId: workflow.projectId },
        project,
      )
    ) {
      return deny('FAILED', 'The task is outside the workflow’s scope');
    }
    if (workflow.archivedAt) return deny('SKIPPED', 'The workflow was archived');
    if (!workflow.enabled) return deny('SKIPPED', 'The workflow was switched off');
    if (project.archivedAt) return deny('SKIPPED', 'The project is archived');
    const task = await tx.task.findFirst({
      where: { id: event.taskId, organizationId: ex.organizationId, projectId: project.id },
      select: {
        status: true,
        priority: true,
        labels: { select: { labelId: true } },
        assignees: { select: { userId: true } },
      },
    });
    if (!task) return deny('SKIPPED', 'The task no longer exists');
    return {
      facts: {
        status: task.status,
        priority: task.priority,
        labelIds: task.labels.map((l) => l.labelId),
        assigneeCount: task.assignees.length,
      },
    };
  }

  private async runSteps(
    tx: Prisma.TransactionClient,
    ex: WorkflowExecution,
    definition: WorkflowDefinition,
    event: TaskEventPayload,
    attempt: number,
    messageAttempt: number,
    touched: Map<string, string>,
  ): Promise<RunOutcome> {
    for (let step = ex.nextStep; step < definition.actions.length; step++) {
      const action = definition.actions[step]!;
      const idempotencyKey = workflowStepKey(ex.id, step);

      // Second lock against repeating a finished step: the log says it already succeeded.
      const done = await tx.workflowExecutionLog.findFirst({
        where: { executionId: ex.id, stepIndex: step, status: 'SUCCEEDED' },
        select: { id: true },
      });
      if (done) {
        await tx.workflowExecution.update({ where: { id: ex.id }, data: { nextStep: step + 1 } });
        continue;
      }

      const handler = this.actions.get(action.type);
      await tx.$executeRaw`SAVEPOINT workflow_step`;
      try {
        if (!handler) throw new PermanentActionError('This action is not available');
        const result = await handler({
          tx,
          organizationId: ex.organizationId,
          workspaceId: event.workspaceId,
          projectId: event.projectId,
          taskId: event.taskId,
          stepIndex: step,
          attempt,
          idempotencyKey,
          action,
          actor: {
            organizationId: ex.organizationId,
            userId: null,
            source: 'workflow',
            workflow: {
              workflowId: ex.workflowId,
              executionId: ex.id,
              depth: ex.depth,
              ancestorWorkflowIds: ex.ancestorWorkflowIds,
            },
          },
        });
        await tx.workflowExecutionLog.create({
          data: {
            organizationId: ex.organizationId,
            executionId: ex.id,
            stepIndex: step,
            attempt,
            actionType: action.type,
            status: 'SUCCEEDED',
            targetType: result?.targetType ?? null,
            targetId: result?.targetId ?? null,
            idempotencyKey,
            outcome: safeOutcome(result),
          },
        });
        await tx.$executeRaw`RELEASE SAVEPOINT workflow_step`;
        if (result?.changed) touched.set(event.taskId, event.projectId);
      } catch (error) {
        // Undo only this action; everything before it stays.
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT workflow_step`;
        // A missing handler is permanent too: retrying will not make the action appear.
        const permanent = !handler || error instanceof PermanentActionError;
        const message = safeError(error);
        this.log.warn(
          `Workflow ${ex.workflowId} run ${ex.id} step ${step} (${action.type}) failed, attempt ${attempt}: ${
            error instanceof Error ? error.message.slice(0, 200) : 'unknown'
          }`,
        );
        await tx.workflowExecutionLog.create({
          data: {
            organizationId: ex.organizationId,
            executionId: ex.id,
            stepIndex: step,
            attempt,
            actionType: action.type,
            status: 'FAILED',
            idempotencyKey,
            error: message,
          },
        });
        if (permanent) return this.finish(tx, ex, 'FAILED', message);
        if (messageAttempt >= this.queue.attempts) {
          return this.finish(tx, ex, 'FAILED', `Gave up after ${messageAttempt} tries: ${message}`);
        }
        // Worth another try: keep the progress, wait in the queue, resume at this very step.
        await tx.workflowExecution.update({
          where: { id: ex.id },
          data: { status: 'QUEUED', error: message },
        });
        return { kind: 'retry', error: message };
      }
      await tx.workflowExecution.update({ where: { id: ex.id }, data: { nextStep: step + 1 } });
    }
    return this.finish(tx, ex, 'SUCCEEDED', null);
  }

  /**
   * After the run has been COMMITTED: tell open screens that these tasks changed (ids only).
   * Only tasks that really changed are announced; a crashed or rolled-back run announces nothing.
   * A hint is never critical, so a failure here is ignored.
   */
  private async announce(organizationId: string, touched: Map<string, string>): Promise<void> {
    for (const [taskId, projectId] of touched) {
      try {
        await this.relay.publish({ organizationId, projectId, taskId, actorId: null });
      } catch {
        this.log.warn('Could not announce a workflow change (screens will see it on refresh)');
      }
    }
  }

  /** The one place that ends a run. SKIPPED keeps its reason in `error`. */
  private async finish(
    tx: Prisma.TransactionClient,
    ex: WorkflowExecution,
    status: 'SUCCEEDED' | 'SKIPPED' | 'FAILED',
    reason: string | null,
  ): Promise<RunOutcome> {
    await tx.workflowExecution.update({
      where: { id: ex.id },
      data: { status, finishedAt: new Date(), error: reason },
    });
    if (status === 'FAILED') {
      // A run that ENDS as failed (not one that will be retried) tells the workflow's creator.
      // Same transaction as the status change; a manual retry that fails again is a new ending.
      const payload: NotifyWorkflowFailedPayload = {
        workflowId: ex.workflowId,
        executionId: ex.id,
      };
      await this.outbox.add(tx, {
        organizationId: ex.organizationId,
        type: NOTIFY_WORKFLOW_FAILED,
        payload: { ...payload },
        dedupeKey: `${NOTIFY_WORKFLOW_FAILED}:${ex.id}:${randomUUID()}`,
      });
    }
    if (status === 'SUCCEEDED') return { kind: 'succeeded' };
    if (status === 'SKIPPED') return { kind: 'skipped', reason: reason ?? '' };
    return { kind: 'failed', error: reason ?? '' };
  }
}
