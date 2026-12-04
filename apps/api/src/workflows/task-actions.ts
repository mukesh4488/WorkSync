import { HttpException, Injectable, OnModuleInit } from '@nestjs/common';
import type { WorkflowAction } from '@worksync/shared';
import { CommentsService } from '../tasks/comments.service';
import type { TaskScope } from '../tasks/change-actor';
import { TasksService } from '../tasks/tasks.service';
import {
  PermanentActionError,
  WorkflowActionRegistry,
  type ActionContext,
  type ActionResult,
} from './action-registry';

type Of<T extends WorkflowAction['type']> = Extract<WorkflowAction, { type: T }>;

/**
 * The five approved task actions (ADR-031). Each one is a thin wrapper: it does NOT change data
 * itself but calls the same task and comment services a person's request uses, with the run's
 * transaction and the workflow as the actor, so every business rule, history line, activity entry
 * and event is the same as for a manual change. The services check, under a lock and before
 * writing, that the task is inside the workflow's scope.
 *
 * A rule that refuses the change (person not in the organization, label of another project,
 * archived project, task outside the scope) is permanent: retrying cannot fix it. Anything else is
 * unexpected and may be retried.
 *
 * Repeat-safety: setting status or priority, adding a person or a label are state-based (already
 * done = nothing written, nothing announced); a comment carries the step's unique automation key.
 */
@Injectable()
export class TaskActions implements OnModuleInit {
  constructor(
    private readonly registry: WorkflowActionRegistry,
    private readonly tasks: TasksService,
    private readonly comments: CommentsService,
  ) {}

  onModuleInit(): void {
    this.registry.register('task.set_status', (c) =>
      this.guard(async () => {
        const a = c.action as Of<'task.set_status'>;
        const changed = await this.tasks.setStatusInTx(c.tx, c.actor, c.taskId, a.status, scope(c));
        return done(c, changed, { status: a.status });
      }),
    );
    this.registry.register('task.set_priority', (c) =>
      this.guard(async () => {
        const a = c.action as Of<'task.set_priority'>;
        const changed = await this.tasks.setPriorityInTx(
          c.tx,
          c.actor,
          c.taskId,
          a.priority,
          scope(c),
        );
        return done(c, changed, { priority: a.priority });
      }),
    );
    this.registry.register('task.assign', (c) =>
      this.guard(async () => {
        const a = c.action as Of<'task.assign'>;
        const changed = await this.tasks.addAssigneeInTx(
          c.tx,
          c.actor,
          c.taskId,
          a.userId,
          scope(c),
        );
        return done(c, changed, { userId: a.userId });
      }),
    );
    this.registry.register('task.add_label', (c) =>
      this.guard(async () => {
        const a = c.action as Of<'task.add_label'>;
        const changed = await this.tasks.addLabelInTx(c.tx, c.actor, c.taskId, a.labelId, scope(c));
        return done(c, changed, { labelId: a.labelId });
      }),
    );
    this.registry.register('task.add_comment', (c) =>
      this.guard(async () => {
        const a = c.action as Of<'task.add_comment'>;
        const actor = c.actor;
        if (!actor.workflow) throw new PermanentActionError('The action has no workflow actor');
        const r = await this.comments.addAutomatedInTx(
          c.tx,
          { ...actor, workflow: actor.workflow },
          c.taskId,
          a.text,
          c.idempotencyKey,
          scope(c),
        );
        // The outcome holds ids only, never the comment text.
        return done(c, r.created, { created: r.created, commentId: r.commentId });
      }),
    );
  }

  /** A refused change is permanent; anything else is passed on as it is (and may be retried). */
  private async guard(run: () => Promise<ActionResult>): Promise<ActionResult> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) {
        throw new PermanentActionError(error.message);
      }
      throw error;
    }
  }
}

const scope = (c: ActionContext): TaskScope => ({
  projectId: c.projectId,
  workspaceId: c.workspaceId,
});

const done = (
  c: ActionContext,
  changed: boolean,
  outcome: Record<string, unknown>,
): ActionResult => ({
  targetType: 'task',
  targetId: c.taskId,
  changed,
  outcome: { changed, ...outcome },
});
