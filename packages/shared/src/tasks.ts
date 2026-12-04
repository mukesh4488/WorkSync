import { z } from 'zod';
import type { TaskPriority, TaskStatus } from './enums';
import type { AttachmentDto } from './attachments';
import type { TaskGitHubLinkDto } from './github';
import type { LabelDto, UserRef } from './projects';
import { TASK_ESTIMATE_MAX } from './sprints';

// ----------------------------------------------------------------- Requests

export const TASK_STATUSES = [
  'BACKLOG',
  'TODO',
  'IN_PROGRESS',
  'IN_REVIEW',
  'COMPLETED',
  'CANCELLED',
] as const;
export const TASK_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
const statusSchema = z.enum(TASK_STATUSES);
const prioritySchema = z.enum(TASK_PRIORITIES);
const isoDate = z.iso.date('Use the format YYYY-MM-DD');

export const createTaskSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(200),
  description: z.string().max(10_000).optional(),
  status: statusSchema.optional(),
  priority: prioritySchema.optional(),
  dueDate: isoDate.nullable().optional(),
  /** Creates a subtask. The parent must be in the same project and must not be a subtask itself. */
  parentTaskId: z.uuid().optional(),
  assigneeIds: z.array(z.uuid()).max(20).optional(),
  labelIds: z.array(z.uuid()).max(20).optional(),
  /** Story points (0..100). Optional. */
  estimate: z.number().int().min(0).max(TASK_ESTIMATE_MAX).nullable().optional(),
});
export type CreateTaskInput = z.infer<typeof createTaskSchema>;

export const updateTaskSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(10_000).nullable().optional(),
    status: statusSchema.optional(),
    priority: prioritySchema.optional(),
    dueDate: isoDate.nullable().optional(),
    estimate: z.number().int().min(0).max(TASK_ESTIMATE_MAX).nullable().optional(),
  })
  .strict();
export type UpdateTaskInput = z.infer<typeof updateTaskSchema>;

/**
 * Drag-and-drop: put the task into `status`, between two neighbours.
 * `afterTaskId` = the task that should end up directly ABOVE it, `beforeTaskId` = directly BELOW.
 * Either may be omitted (top or bottom of the column). The server works out the exact position.
 */
export const moveTaskSchema = z.object({
  status: statusSchema,
  afterTaskId: z.uuid().nullable().optional(),
  beforeTaskId: z.uuid().nullable().optional(),
});
export type MoveTaskInput = z.infer<typeof moveTaskSchema>;

export const setAssigneesSchema = z.object({ userIds: z.array(z.uuid()).max(20) });
export type SetAssigneesInput = z.infer<typeof setAssigneesSchema>;

export const setLabelsSchema = z.object({ labelIds: z.array(z.uuid()).max(20) });
export type SetLabelsInput = z.infer<typeof setLabelsSchema>;

export const addDependencySchema = z.object({ dependsOnTaskId: z.uuid() });
export type AddDependencyInput = z.infer<typeof addDependencySchema>;

export const commentBodySchema = z.object({
  body: z.string().trim().min(1, 'Write something first').max(5000),
});
export type CommentBodyInput = z.infer<typeof commentBodySchema>;

/** "a,b,c" -> ["a","b","c"] (query strings carry lists as comma-separated text). */
const splitCsv = (s: string): string[] =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

const statusList = z.string().transform(splitCsv).pipe(z.array(statusSchema).max(20));
const priorityList = z.string().transform(splitCsv).pipe(z.array(prioritySchema).max(20));

const boolString = z
  .enum(['true', 'false'])
  .optional()
  .transform((v) => v === 'true');

export const TASK_SORT_FIELDS = [
  'position',
  'dueDate',
  'priority',
  'createdAt',
  'updatedAt',
  'number',
] as const;

/** Query string for listing/searching tasks. Every field is optional. */
export const listTasksQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: statusList.optional(),
  priority: priorityList.optional(),
  /** a user id, "me", or "unassigned" */
  assignee: z.union([z.uuid(), z.literal('me'), z.literal('unassigned')]).optional(),
  labelId: z.uuid().optional(),
  projectId: z.uuid().optional(),
  /** only tasks of projects in this workspace */
  workspaceId: z.uuid().optional(),
  /** a sprint id, or "none" for tasks that are in no open sprint (the backlog) */
  sprintId: z.union([z.uuid(), z.literal('none')]).optional(),
  dueBefore: isoDate.optional(),
  dueAfter: isoDate.optional(),
  overdue: boolString,
  /** "true" also returns subtasks as separate rows (the board hides them). */
  includeSubtasks: boolString,
  sort: z.enum(TASK_SORT_FIELDS).default('position'),
  order: z.enum(['asc', 'desc']).default('asc'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type ListTasksQuery = z.infer<typeof listTasksQuerySchema>;

// ---------------------------------------------------------------- Responses

export interface TaskSummaryDto {
  id: string;
  /** Human-friendly id such as "WS-12". */
  key: string;
  number: number;
  projectId: string;
  projectKey: string;
  projectName: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string | null;
  completedAt: string | null;
  /** Story points, or null when not estimated. */
  estimate: number | null;
  /** The open (planned or active) sprint the task is in, if any. */
  sprint: { id: string; name: string } | null;
  position: number;
  parentTaskId: string | null;
  assignees: UserRef[];
  labels: LabelDto[];
  subtaskCount: number;
  subtasksCompleted: number;
  commentCount: number;
  attachmentCount: number;
  /** True when at least one task it depends on is not finished yet. */
  blocked: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TaskRef {
  id: string;
  key: string;
  title: string;
  status: TaskStatus;
}

export interface TaskDetailDto extends TaskSummaryDto {
  description: string | null;
  createdBy: UserRef;
  subtasks: TaskSummaryDto[];
  blockedBy: TaskRef[];
  attachments: AttachmentDto[];
  blocking: TaskRef[];
  githubLinks: TaskGitHubLinkDto[];
}

export interface CommentDto {
  id: string;
  taskId: string;
  /** Null for an automatic comment written by a workflow. */
  author: UserRef | null;
  /** True when a workflow wrote it (shown as "Automation", never as a person). */
  automated: boolean;
  workflowId: string | null;
  body: string;
  createdAt: string;
  editedAt: string | null;
}

export interface TaskHistoryDto {
  id: string;
  field: string;
  oldValue: string | null;
  newValue: string | null;
  /** Empty when the system made the change (for example a merged GitHub pull request). */
  actor: UserRef | null;
  createdAt: string;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}
