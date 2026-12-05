import {
  createWorkflowSchema,
  type CreateWorkflowInput,
  type TaskPriority,
  type TaskStatus,
  type UpdateWorkflowInput,
  type WorkflowAction,
  type WorkflowCondition,
  type WorkflowDto,
  type WorkflowTrigger,
} from '@worksync/shared';
import { ApiError } from '@/lib/api';

/**
 * The builder's form state and the conversion to and from the API shapes.
 * The RULES (what is a valid trigger, how many actions, which fields) live in the shared Zod
 * schemas and on the server; this file only turns form fields into the shape those schemas read,
 * and turns their messages into text for the right field.
 */

let counter = 0;
const nextKey = () => `k${++counter}`;

export interface TriggerForm {
  type: WorkflowTrigger['type'];
  from: TaskStatus | '';
  to: TaskStatus | '';
  userId: string;
  repositoryId: string;
}
export interface ConditionForm {
  key: string;
  type: WorkflowCondition['type'];
  statuses: TaskStatus[];
  priorities: TaskPriority[];
  labelId: string;
}
export interface ActionForm {
  key: string;
  type: WorkflowAction['type'];
  status: TaskStatus | '';
  priority: TaskPriority | '';
  userId: string;
  labelId: string;
  text: string;
}
export interface WorkflowFormState {
  name: string;
  description: string;
  workspaceId: string;
  /** '' = the whole workspace. */
  projectId: string;
  trigger: TriggerForm;
  conditions: ConditionForm[];
  actions: ActionForm[];
}

export const newTrigger = (): TriggerForm => ({
  type: 'task.created',
  from: '',
  to: '',
  userId: '',
  repositoryId: '',
});
export const newCondition = (type: ConditionForm['type'] = 'task.status_in'): ConditionForm => ({
  key: nextKey(),
  type,
  statuses: [],
  priorities: [],
  labelId: '',
});
export const newAction = (type: ActionForm['type'] = 'task.set_status'): ActionForm => ({
  key: nextKey(),
  type,
  status: '',
  priority: '',
  userId: '',
  labelId: '',
  text: '',
});
export const emptyForm = (workspaceId = '', projectId = ''): WorkflowFormState => ({
  name: '',
  description: '',
  workspaceId,
  projectId,
  trigger: newTrigger(),
  conditions: [],
  actions: [newAction()],
});

/** Opens a saved workflow in the form. */
export function fromWorkflow(w: WorkflowDto): WorkflowFormState {
  const t = w.trigger;
  return {
    name: w.name,
    description: w.description ?? '',
    workspaceId: w.workspaceId,
    projectId: w.projectId ?? '',
    trigger: {
      ...newTrigger(),
      type: t.type,
      from: t.type === 'task.status_changed' ? (t.from ?? '') : '',
      to: t.type === 'task.status_changed' ? (t.to ?? '') : '',
      userId: t.type === 'task.assigned' ? (t.userId ?? '') : '',
      repositoryId: t.type === 'github.pull_request.merged' ? (t.repositoryId ?? '') : '',
    },
    conditions: w.conditions.map((c) => ({
      ...newCondition(c.type),
      statuses: c.type === 'task.status_in' ? [...c.statuses] : [],
      priorities: c.type === 'task.priority_in' ? [...c.priorities] : [],
      labelId: c.type === 'task.has_label' ? c.labelId : '',
    })),
    actions: w.actions.map((a) => ({
      ...newAction(a.type),
      status: a.type === 'task.set_status' ? a.status : '',
      priority: a.type === 'task.set_priority' ? a.priority : '',
      userId: a.type === 'task.assign' ? a.userId : '',
      labelId: a.type === 'task.add_label' ? a.labelId : '',
      text: a.type === 'task.add_comment' ? a.text : '',
    })),
  };
}

// ------------------------------------------------------------ form -> API

const opt = (v: string) => (v === '' ? undefined : v);

export function triggerOf(t: TriggerForm): unknown {
  switch (t.type) {
    case 'task.status_changed':
      return { type: t.type, from: opt(t.from), to: opt(t.to) };
    case 'task.assigned':
      return { type: t.type, userId: opt(t.userId) };
    case 'github.pull_request.merged':
      return { type: t.type, repositoryId: opt(t.repositoryId) };
    default:
      return { type: t.type };
  }
}

export function conditionOf(c: ConditionForm): unknown {
  switch (c.type) {
    case 'task.status_in':
      return { type: c.type, statuses: c.statuses };
    case 'task.priority_in':
      return { type: c.type, priorities: c.priorities };
    case 'task.has_label':
      return { type: c.type, labelId: opt(c.labelId) };
    default:
      return { type: c.type };
  }
}

export function actionOf(a: ActionForm): unknown {
  switch (a.type) {
    case 'task.set_status':
      return { type: a.type, status: opt(a.status) };
    case 'task.set_priority':
      return { type: a.type, priority: opt(a.priority) };
    case 'task.assign':
      return { type: a.type, userId: opt(a.userId) };
    case 'task.add_label':
      return { type: a.type, labelId: opt(a.labelId) };
    case 'task.add_comment':
      return { type: a.type, text: a.text.trim() };
  }
}

/** The create body. `enabled: false` is a draft. */
export function toCreateInput(f: WorkflowFormState, enabled: boolean): unknown {
  return {
    name: f.name,
    description: f.description.trim() === '' ? null : f.description,
    workspaceId: f.workspaceId,
    projectId: f.projectId === '' ? null : f.projectId,
    enabled,
    trigger: triggerOf(f.trigger),
    conditions: f.conditions.map(conditionOf),
    actions: f.actions.map(actionOf),
  };
}

/** The update body: never the scope, never `enabled` (that has its own buttons). */
export function toUpdateInput(f: WorkflowFormState): UpdateWorkflowInput {
  return {
    name: f.name,
    description: f.description.trim() === '' ? null : f.description,
    trigger: triggerOf(f.trigger),
    conditions: f.conditions.map(conditionOf),
    actions: f.actions.map(actionOf),
  } as UpdateWorkflowInput;
}

/** The definition sent to a dry run (the server validates it again). */
export function toDryRunDefinition(f: WorkflowFormState) {
  return {
    workspaceId: f.workspaceId,
    projectId: f.projectId === '' ? null : f.projectId,
    trigger: triggerOf(f.trigger),
    conditions: f.conditions.map(conditionOf),
    actions: f.actions.map(actionOf),
  };
}

// ----------------------------------------------------------- validation

/** Field paths look like "name", "trigger.userId", "actions.2.labelId", "conditions". */
export type FieldErrors = Record<string, string>;

const PICKER_HINTS: [RegExp, string][] = [
  [/(^|\.)userId$/, 'Choose a person'],
  [/(^|\.)labelId$/, 'Choose a label'],
  [/(^|\.)status$/, 'Choose a status'],
  [/(^|\.)priority$/, 'Choose a priority'],
  [/(^|\.)statuses$/, 'Choose at least one status'],
  [/(^|\.)priorities$/, 'Choose at least one priority'],
  [/(^|\.)text$/, 'Write the comment'],
];

/** Turns a schema message into one a person can act on (empty pickers say "Choose…"). */
function friendly(path: string, message: string): string {
  if (/invalid|expected|required|too small|at least/i.test(message)) {
    const hint = PICKER_HINTS.find(([re]) => re.test(path));
    if (hint) return hint[1];
  }
  return message;
}

/**
 * Checks the form with the shared schema (the same one the server uses) and returns messages
 * keyed by field. An empty object means "ready to send". Nothing here is a second rulebook.
 */
export function validateForm(f: WorkflowFormState): FieldErrors {
  const parsed = createWorkflowSchema.safeParse(toCreateInput(f, false));
  if (parsed.success) return {};
  const errors: FieldErrors = {};
  for (const issue of parsed.error.issues) {
    const path = issue.path.join('.');
    if (!(path in errors)) errors[path] = friendly(path, issue.message);
  }
  return errors;
}

/** Problems reported by the server: `details: [{path, message}]` (or `field`). */
export function serverFieldErrors(error: unknown): { fields: FieldErrors; banner: string | null } {
  if (!(error instanceof ApiError)) {
    return { fields: {}, banner: 'Something went wrong. Please try again.' };
  }
  const fields: FieldErrors = {};
  for (const d of (error.details ?? []) as { path?: string; field?: string; message: string }[]) {
    const key = d.path ?? d.field;
    if (key && !(key in fields)) fields[key] = d.message;
  }
  if (Object.keys(fields).length) return { fields, banner: null };
  if (error.status >= 500)
    return { fields: {}, banner: 'The server had a problem. Please try again shortly.' };
  return { fields: {}, banner: error.message };
}

// -------------------------------------------------------------- reordering

/** Moves the item at `index` one place up (-1) or down (+1). Returns the same list when it cannot. */
export function moveItem<T>(items: readonly T[], index: number, direction: -1 | 1): T[] {
  const to = index + direction;
  if (index < 0 || index >= items.length || to < 0 || to >= items.length) return [...items];
  const next = [...items];
  [next[index], next[to]] = [next[to]!, next[index]!];
  return next;
}

export type { CreateWorkflowInput };
