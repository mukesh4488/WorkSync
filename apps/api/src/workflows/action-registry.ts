import { Injectable } from '@nestjs/common';
import type { Prisma } from '@worksync/database';
import type { WorkflowAction, WorkflowActionType } from '@worksync/shared';
import type { ChangeActor } from '../tasks/change-actor';

/** Everything an action may use. Nothing else: no request, no user session, no other tenant. */
export interface ActionContext {
  /**
   * The run's transaction. Whatever the action writes is saved together with its log line and the
   * step counter, or not at all, so a step can never be half done or done twice.
   */
  tx: Prisma.TransactionClient;
  organizationId: string;
  workspaceId: string;
  projectId: string;
  taskId: string;
  stepIndex: number;
  /** Counts up across retries of this run (1 on the first). */
  attempt: number;
  /** "<execution id>:<step>". Stable across retries: use it to make the effect repeat-safe. */
  idempotencyKey: string;
  action: WorkflowAction;
  /** Records the change as the workflow (not a person) and carries the workflow chain. */
  actor: ChangeActor & { userId: null };
}

export interface ActionResult {
  targetType?: string;
  targetId?: string;
  /** True only if the task really changed. Open screens are told to refresh only then. */
  changed?: boolean;
  /** Small, safe facts about what happened (ids, counts, "changed: false"). Never free text. */
  outcome?: Record<string, unknown>;
}

export type ActionHandler = (context: ActionContext) => Promise<ActionResult | void>;

/**
 * An error that retrying cannot fix (the target is gone, the person left the organization...).
 * The message is shown in the run's log, so write it for people and keep secrets out of it.
 */
export class PermanentActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentActionError';
  }
}

/** Which code performs which action type. Slice 5 registers the five approved task actions. */
@Injectable()
export class WorkflowActionRegistry {
  private readonly handlers = new Map<string, ActionHandler>();

  register(type: WorkflowActionType, handler: ActionHandler): void {
    if (this.handlers.has(type)) throw new Error(`An action handler for "${type}" already exists`);
    this.handlers.set(type, handler);
  }

  /** For tests, which swap handlers in and out. */
  unregister(type: WorkflowActionType): void {
    this.handlers.delete(type);
  }

  get(type: string): ActionHandler | undefined {
    return this.handlers.get(type);
  }
}
