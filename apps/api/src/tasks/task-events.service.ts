import { Injectable } from '@nestjs/common';
import type { Prisma } from '@worksync/database';
import {
  taskEventPayloadSchemaV1,
  type TaskEventActor,
  type TaskEventPayload,
  type TaskStatus,
  type WorkflowTaskEventType,
} from '@worksync/shared';
import {
  NOTIFY_TASK_ASSIGNED,
  type NotifyTaskAssignedPayload,
} from '../notifications/notification-events';
import { OutboxService } from '../queue/outbox.service';
import type { ChangeActor } from './change-actor';

/** The few facts about a task an event needs. */
export interface TaskEventSubject {
  id: string;
  projectId: string;
  workspaceId: string;
}

type Common = Omit<Extract<TaskEventPayload, { event: 'task.created' }>, 'event'>;

/**
 * Writes task events (task.created, task.status_changed, task.assigned) into the outbox, inside
 * the SAME transaction as the task change, so they are saved or lost together (ADR-009/031).
 * The caller decides that something REALLY changed; this class never looks at "no change" cases.
 *
 * Each event has a key that comes from the change itself (the task, or the task-history row of
 * the change), so the same change can never produce two events.
 */
@Injectable()
export class TaskEventsService {
  constructor(private readonly outbox: OutboxService) {}

  private common(actor: ChangeActor, task: TaskEventSubject): Common {
    const wf = actor.workflow;
    const eventActor: TaskEventActor = wf
      ? {
          kind: 'system',
          source: 'workflow',
          workflowId: wf.workflowId,
          executionId: wf.executionId,
        }
      : actor.userId
        ? { kind: 'user', userId: actor.userId }
        : { kind: 'system', source: actor.source ?? 'system' };
    return {
      version: 1,
      organizationId: actor.organizationId,
      workspaceId: task.workspaceId,
      projectId: task.projectId,
      taskId: task.id,
      actor: eventActor,
      // A change made by a workflow is one level deeper than the run that made it.
      chain: wf
        ? { depth: wf.depth + 1, ancestorWorkflowIds: [...wf.ancestorWorkflowIds, wf.workflowId] }
        : { depth: 0, ancestorWorkflowIds: [] },
    };
  }

  private write(
    tx: Prisma.TransactionClient,
    type: WorkflowTaskEventType,
    payload: TaskEventPayload,
    dedupeKey: string,
  ) {
    // Checked here so a bad payload fails the transaction instead of poisoning the queue later.
    taskEventPayloadSchemaV1.parse(payload);
    return this.outbox.add(tx, {
      organizationId: payload.organizationId,
      type,
      payload,
      dedupeKey,
    });
  }

  created(tx: Prisma.TransactionClient, actor: ChangeActor, task: TaskEventSubject) {
    return this.write(
      tx,
      'task.created',
      { ...this.common(actor, task), event: 'task.created' },
      `task.created:${task.id}`,
    );
  }

  statusChanged(
    tx: Prisma.TransactionClient,
    actor: ChangeActor,
    task: TaskEventSubject,
    change: { historyId: string; from: TaskStatus; to: TaskStatus },
  ) {
    return this.write(
      tx,
      'task.status_changed',
      {
        ...this.common(actor, task),
        event: 'task.status_changed',
        from: change.from,
        to: change.to,
      },
      `task.status_changed:${task.id}:${change.historyId}`,
    );
  }

  /** One event per person who was newly assigned. `changeKey` is the history row, or "created". */
  async assigned(
    tx: Prisma.TransactionClient,
    actor: ChangeActor,
    task: TaskEventSubject,
    userIds: readonly string[],
    changeKey: string,
  ) {
    for (const userId of userIds) {
      await this.write(
        tx,
        'task.assigned',
        { ...this.common(actor, task), event: 'task.assigned', userId },
        `task.assigned:${task.id}:${changeKey}:${userId}`,
      );
      // The same change also notifies the person (never the one who made it). Same transaction,
      // same stable key, so it is saved or lost with the assignment and never doubled.
      const payload: NotifyTaskAssignedPayload = {
        taskId: task.id,
        projectId: task.projectId,
        recipientId: userId,
        actorId: actor.userId,
      };
      await this.outbox.add(tx, {
        organizationId: actor.organizationId,
        type: NOTIFY_TASK_ASSIGNED,
        payload: { ...payload },
        dedupeKey: `${NOTIFY_TASK_ASSIGNED}:${task.id}:${changeKey}:${userId}`,
      });
    }
  }

  /**
   * A pull request linked to this task was merged (the first time only; the caller decides).
   * Ids and the pull request NUMBER only: never its title, text, branch name or address.
   * It starts a chain at depth 0, like any outside event. One per task and pull request.
   */
  pullRequestMerged(
    tx: Prisma.TransactionClient,
    organizationId: string,
    task: TaskEventSubject,
    pullRequest: { repositoryId: string; number: number },
  ) {
    return this.write(
      tx,
      'github.pull_request.merged',
      {
        version: 1,
        organizationId,
        workspaceId: task.workspaceId,
        projectId: task.projectId,
        taskId: task.id,
        actor: { kind: 'system', source: 'github' },
        chain: { depth: 0, ancestorWorkflowIds: [] },
        event: 'github.pull_request.merged',
        repositoryId: pullRequest.repositoryId,
        pullRequestNumber: pullRequest.number,
      },
      `github.pull_request.merged:${pullRequest.repositoryId}:${pullRequest.number}:${task.id}`,
    );
  }
}
