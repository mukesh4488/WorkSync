/**
 * Who a change is recorded as. A person has a user id; an automatic change (for example a merged
 * pull request) has none and says where it came from instead, so history and activity can show
 * "System" and the source.
 */
export interface ChangeActor {
  organizationId: string;
  userId: string | null;
  source?: string;
  /**
   * Set only when a workflow made the change. It lets the task events written for that change say
   * which workflow chain they belong to, so automation can never loop forever.
   */
  workflow?: {
    workflowId: string;
    executionId: string;
    /** The depth and ancestors of the run that is making this change. */
    depth: number;
    ancestorWorkflowIds: readonly string[];
  };
}

/** The task a workflow may act on: its project, and that project's workspace. */
export interface TaskScope {
  projectId: string;
  workspaceId: string;
}

/** What activity entries say about where a change came from (nothing for a person). */
export function actorSourceMeta(actor: ChangeActor): Record<string, string> {
  if (actor.workflow) {
    return {
      source: 'workflow',
      workflowId: actor.workflow.workflowId,
      executionId: actor.workflow.executionId,
    };
  }
  return actor.source ? { source: actor.source } : {};
}
