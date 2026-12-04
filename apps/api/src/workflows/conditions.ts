import type { WorkflowCondition } from '@worksync/shared';

/** The facts about the task that conditions look at. */
export interface TaskFacts {
  status: string;
  priority: string;
  labelIds: readonly string[];
  assigneeCount: number;
}

export type ConditionVerdict = { ok: true } | { ok: false; failed: WorkflowCondition['type'] };

/** All conditions must hold (AND). No conditions = always true. */
export function evaluateConditions(
  conditions: readonly WorkflowCondition[],
  facts: TaskFacts,
): ConditionVerdict {
  for (const c of conditions) {
    let holds: boolean;
    switch (c.type) {
      case 'task.status_in':
        holds = c.statuses.includes(facts.status as (typeof c.statuses)[number]);
        break;
      case 'task.priority_in':
        holds = c.priorities.includes(facts.priority as (typeof c.priorities)[number]);
        break;
      case 'task.has_label':
        holds = facts.labelIds.includes(c.labelId);
        break;
      case 'task.is_unassigned':
        holds = facts.assigneeCount === 0;
        break;
      default:
        holds = false; // an unknown condition never passes
    }
    if (!holds) return { ok: false, failed: c.type };
  }
  return { ok: true };
}
