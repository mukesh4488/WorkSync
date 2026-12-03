import { z } from 'zod';
import type { ProjectStatus, TaskPriority, TaskStatus } from './enums';

// ------------------------------------------------------------------ Helpers

/** Board columns, left to right. */
export const TASK_STATUS_ORDER: readonly TaskStatus[] = [
  'BACKLOG',
  'TODO',
  'IN_PROGRESS',
  'IN_REVIEW',
  'COMPLETED',
  'CANCELLED',
];

/** Higher number = more urgent. Used for sorting. */
export const TASK_PRIORITY_RANK: Record<TaskPriority, number> = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};

/** A finished task is never "overdue". */
export function isClosedStatus(status: TaskStatus): boolean {
  return status === 'COMPLETED' || status === 'CANCELLED';
}

/** Today as "YYYY-MM-DD" (UTC). Dates without a time are compared as plain strings. */
export function todayIso(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** A task is overdue when its due date is before today and it is not completed or cancelled. */
export function isOverdue(
  task: { dueDate: string | null; status: TaskStatus },
  today = todayIso(),
): boolean {
  return task.dueDate !== null && task.dueDate < today && !isClosedStatus(task.status);
}

/**
 * Project progress = completed tasks / (all tasks - cancelled tasks), as a whole percent.
 * Cancelled tasks are left out because they will never be done. Returns null when there is
 * nothing to measure (so the UI can say "no tasks" instead of showing a misleading 0% or 100%).
 */
export function computeProgress(byStatus: Record<TaskStatus, number>): number | null {
  const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
  const countable = total - byStatus.CANCELLED;
  if (countable <= 0) return null;
  return Math.round((byStatus.COMPLETED / countable) * 100);
}

// ----------------------------------------------------------------- Requests

const isoDate = z.iso.date('Use the format YYYY-MM-DD');

export const projectKeySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9]{1,9}$/, 'Key must be 2–10 letters or digits, starting with a letter');

export const PROJECT_STATUSES = ['PLANNING', 'ACTIVE', 'ON_HOLD', 'COMPLETED'] as const;
const projectStatusSchema = z.enum(PROJECT_STATUSES);

const datesInOrder = (v: { startDate?: string | null; dueDate?: string | null }) =>
  !v.startDate || !v.dueDate || v.dueDate >= v.startDate;
const datesMessage = { message: 'Due date must be on or after the start date', path: ['dueDate'] };

export const createProjectSchema = z
  .object({
    workspaceId: z.uuid(),
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
    key: projectKeySchema.optional(),
    description: z.string().trim().max(2000).optional(),
    status: projectStatusSchema.optional(),
    startDate: isoDate.nullable().optional(),
    dueDate: isoDate.nullable().optional(),
  })
  .refine(datesInOrder, datesMessage);
export type CreateProjectInput = z.infer<typeof createProjectSchema>;

export const updateProjectSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    status: projectStatusSchema.optional(),
    startDate: isoDate.nullable().optional(),
    dueDate: isoDate.nullable().optional(),
    /** Opt-in: a merged GitHub pull request naming a task of this project completes it. */
    githubMergeCompletes: z.boolean().optional(),
  })
  .strict()
  .refine(datesInOrder, datesMessage);
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;

/** Deleting a project is permanent: its name must be retyped (and it must be archived first). */
export const deleteProjectSchema = z.object({
  confirmName: z.string().min(1, 'Type the project name to confirm'),
});
export type DeleteProjectInput = z.infer<typeof deleteProjectSchema>;

export const addProjectMemberSchema = z.object({ userId: z.uuid() });
export type AddProjectMemberInput = z.infer<typeof addProjectMemberSchema>;

export const listProjectsQuerySchema = z.object({
  workspaceId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
  status: projectStatusSchema.optional(),
  /** "true" also returns archived projects. */
  includeArchived: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});
export type ListProjectsQuery = z.infer<typeof listProjectsQuerySchema>;

export const createLabelSchema = z.object({
  name: z.string().trim().min(1).max(30),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex colour like #4f46e5'),
});
export type CreateLabelInput = z.infer<typeof createLabelSchema>;

export const updateLabelSchema = createLabelSchema.partial().strict();
export type UpdateLabelInput = z.infer<typeof updateLabelSchema>;

// ---------------------------------------------------------------- Responses

export interface UserRef {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
}

export interface LabelDto {
  id: string;
  projectId: string;
  name: string;
  color: string;
}

export interface ProjectStats {
  total: number;
  open: number;
  completed: number;
  overdue: number;
  byStatus: Record<TaskStatus, number>;
  byPriority: Record<TaskPriority, number>;
  /** Whole percent, or null when there are no countable tasks. See computeProgress. */
  progress: number | null;
}

export interface ProjectDto {
  id: string;
  workspaceId: string;
  name: string;
  key: string;
  description: string | null;
  status: ProjectStatus;
  startDate: string | null;
  dueDate: string | null;
  archivedAt: string | null;
  githubMergeCompletes: boolean;
  createdAt: string;
  memberCount: number;
  stats: ProjectStats;
}

export interface ProjectMemberDto {
  user: UserRef;
  addedAt: string;
}

export interface ActivityDto {
  id: string;
  type: string;
  entityType: string;
  entityId: string;
  actor: UserRef | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface OrgStats {
  projects: number;
  openTasks: number;
  overdueTasks: number;
  myOpenTasks: number;
}
