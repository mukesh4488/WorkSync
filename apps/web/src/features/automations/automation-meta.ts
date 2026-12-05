import type {
  WorkflowAction,
  WorkflowCondition,
  WorkflowExecutionStatus,
  WorkflowStepStatus,
  WorkflowTrigger,
} from '@worksync/shared';
import { PRIORITY_LABELS, STATUS_LABELS } from '@/lib/task-meta';

export const TRIGGER_LABELS: Record<WorkflowTrigger['type'], string> = {
  'task.created': 'A task is created',
  'task.status_changed': 'A task’s status changes',
  'task.assigned': 'A person is assigned to a task',
  'github.pull_request.merged': 'A pull request is merged',
};

export const CONDITION_LABELS: Record<WorkflowCondition['type'], string> = {
  'task.status_in': 'Status is one of',
  'task.priority_in': 'Priority is one of',
  'task.has_label': 'Has a label',
  'task.is_unassigned': 'Has nobody assigned',
};

export const ACTION_LABELS: Record<WorkflowAction['type'], string> = {
  'task.set_status': 'Change the status',
  'task.set_priority': 'Set the priority',
  'task.assign': 'Assign a person',
  'task.add_label': 'Add a label',
  'task.add_comment': 'Add a comment',
};

/** What caused a run, in words. */
export const EVENT_LABELS: Record<string, string> = {
  'task.created': 'Task created',
  'task.status_changed': 'Status changed',
  'task.assigned': 'Person assigned',
  'github.pull_request.merged': 'Pull request merged',
};

export const EXECUTION_STATUS_LABELS: Record<WorkflowExecutionStatus, string> = {
  QUEUED: 'Waiting',
  RUNNING: 'Running',
  SUCCEEDED: 'Succeeded',
  FAILED: 'Failed',
  SKIPPED: 'Skipped',
};

export const STEP_STATUS_LABELS: Record<WorkflowStepStatus | 'PENDING' | 'NOT_RUN', string> = {
  SUCCEEDED: 'Succeeded',
  FAILED: 'Failed',
  SKIPPED: 'Skipped',
  PENDING: 'Pending',
  NOT_RUN: 'Not run',
};

/** Looks up names for ids. Unknown ids (a person who left, a deleted label) get a neutral text. */
export interface NameLookup {
  person: (id: string) => string;
  label: (id: string) => string;
}

const list = (items: string[]) => items.join(', ');

export function describeTrigger(t: WorkflowTrigger, names: NameLookup): string {
  switch (t.type) {
    case 'task.status_changed': {
      const from = t.from ? ` from ${STATUS_LABELS[t.from]}` : '';
      const to = t.to ? ` to ${STATUS_LABELS[t.to]}` : '';
      return `A task’s status changes${from}${to}`;
    }
    case 'task.assigned':
      return t.userId ? `${names.person(t.userId)} is assigned to a task` : TRIGGER_LABELS[t.type];
    case 'github.pull_request.merged':
      return t.repositoryId ? 'A pull request is merged (one repository)' : TRIGGER_LABELS[t.type];
    default:
      return TRIGGER_LABELS[t.type];
  }
}

export function describeCondition(c: WorkflowCondition, names: NameLookup): string {
  switch (c.type) {
    case 'task.status_in':
      return `Status is ${list(c.statuses.map((s) => STATUS_LABELS[s]))}`;
    case 'task.priority_in':
      return `Priority is ${list(c.priorities.map((p) => PRIORITY_LABELS[p]))}`;
    case 'task.has_label':
      return `Has the label “${names.label(c.labelId)}”`;
    case 'task.is_unassigned':
      return 'Has nobody assigned';
  }
}

export function describeAction(a: WorkflowAction, names: NameLookup): string {
  switch (a.type) {
    case 'task.set_status':
      return `Change the status to ${STATUS_LABELS[a.status]}`;
    case 'task.set_priority':
      return `Set the priority to ${PRIORITY_LABELS[a.priority]}`;
    case 'task.assign':
      return `Assign ${names.person(a.userId)}`;
    case 'task.add_label':
      return `Add the label “${names.label(a.labelId)}”`;
    case 'task.add_comment':
      return `Add the comment “${a.text}”`;
  }
}

/** "1 min", "2 h 5 min" between two ISO times; null when either is missing. */
export function durationText(from: string | null, to: string | null): string | null {
  if (!from || !to) return null;
  const s = Math.max(0, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 1000));
  if (s < 1) return 'under a second';
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
