import type { TaskEventPayload, WorkflowTrigger } from '@worksync/shared';

/**
 * Does this workflow's trigger options (the optional from/to status, the assigned person) fit
 * the event? The scope, organization and trigger TYPE are decided earlier, by the database query.
 */
export function triggerFitsEvent(trigger: WorkflowTrigger, event: TaskEventPayload): boolean {
  if (trigger.type !== event.event) return false;
  switch (trigger.type) {
    case 'task.created':
      return true;
    case 'task.status_changed':
      return (
        event.event === 'task.status_changed' &&
        (trigger.from === undefined || trigger.from === event.from) &&
        (trigger.to === undefined || trigger.to === event.to)
      );
    case 'task.assigned':
      return (
        event.event === 'task.assigned' &&
        (trigger.userId === undefined || trigger.userId === event.userId)
      );
    case 'github.pull_request.merged':
      return (
        event.event === 'github.pull_request.merged' &&
        (trigger.repositoryId === undefined || trigger.repositoryId === event.repositoryId)
      );
    default:
      return false;
  }
}
