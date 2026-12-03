import { z } from 'zod';
import type { TaskStatus } from './enums';
import type { UserRef } from './projects';

// ----------------------------------------------------------------- Limits

export const SPRINT_NAME_MAX = 80;
export const SPRINT_GOAL_MAX = 500;
/** A sprint is a short, time-boxed plan. Also keeps the burndown series small. */
export const SPRINT_MAX_DAYS = 92;
/** Tasks in one sprint at most (keeps pages, reports and the frozen report a sane size). */
export const SPRINT_MAX_TASKS = 500;
/** Most tasks that can be added in one request. */
export const SPRINT_ADD_BATCH_MAX = 100;
/** A task's size in story points. Also enforced by a database rule. */
export const TASK_ESTIMATE_MAX = 100;

export const SPRINT_STATUSES = ['PLANNED', 'ACTIVE', 'COMPLETED'] as const;
export type SprintStatus = (typeof SPRINT_STATUSES)[number];
export const SPRINT_TASK_OUTCOMES = ['DONE', 'CARRIED_OVER', 'DROPPED'] as const;
export type SprintTaskOutcome = (typeof SPRINT_TASK_OUTCOMES)[number];
export const SPRINT_EVENT_TYPES = [
  'CREATED',
  'STARTED',
  'COMPLETED',
  'TASK_ADDED',
  'TASK_REMOVED',
  'TASK_CARRIED_OVER',
] as const;
export type SprintEventType = (typeof SPRINT_EVENT_TYPES)[number];

// -------------------------------------------------------- Pure rules (shared)

/** The key that makes sprint names unique per workspace regardless of capitals and extra spaces. */
export function sprintNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * The only legal lifecycle: planned -> active -> completed. Nothing goes backwards, a planned
 * sprint cannot be completed without running, and a completed sprint is final.
 */
export function canTransitionSprint(from: SprintStatus, to: SprintStatus): boolean {
  return (from === 'PLANNED' && to === 'ACTIVE') || (from === 'ACTIVE' && to === 'COMPLETED');
}

/** What can still be done with a sprint in each state. */
export const sprintRules = {
  /** Name, goal and dates. Dates of a running sprint can change (to extend it), a finished one is frozen. */
  canEdit: (status: SprintStatus) => status !== 'COMPLETED',
  /** Adding and removing tasks (scope changes of a running sprint are recorded in its history). */
  canChangeTasks: (status: SprintStatus) => status !== 'COMPLETED',
  /** Only planned sprints can be deleted; finished ones are history. */
  canDelete: (status: SprintStatus) => status === 'PLANNED',
};

const DAY_MS = 86_400_000;
/** Whole days between two "YYYY-MM-DD" dates, both included (the same day counts as 1). */
export function sprintDayCount(startDate: string, endDate: string): number {
  const days = Math.round(
    (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / DAY_MS,
  );
  return days + 1;
}

// --------------------------------------------------------------- Requests

const isoDate = z.iso.date('Use the format YYYY-MM-DD');
export const sprintNameSchema = z
  .string()
  .trim()
  .min(1, 'Give the sprint a name')
  .max(SPRINT_NAME_MAX, `At most ${SPRINT_NAME_MAX} characters`);
const goalSchema = z.string().trim().max(SPRINT_GOAL_MAX, `At most ${SPRINT_GOAL_MAX} characters`);

/** The end may not be before the start, and a sprint cannot be longer than SPRINT_MAX_DAYS. */
function checkDates(value: { startDate?: string; endDate?: string }, ctx: z.RefinementCtx): void {
  if (!value.startDate || !value.endDate) return;
  const days = sprintDayCount(value.startDate, value.endDate);
  if (days < 1) {
    ctx.addIssue({
      code: 'custom',
      path: ['endDate'],
      message: 'The end date cannot be before the start date',
    });
  } else if (days > SPRINT_MAX_DAYS) {
    ctx.addIssue({
      code: 'custom',
      path: ['endDate'],
      message: `A sprint can last at most ${SPRINT_MAX_DAYS} days`,
    });
  }
}

export const createSprintSchema = z
  .object({
    workspaceId: z.uuid(),
    name: sprintNameSchema,
    goal: goalSchema.nullish(),
    startDate: isoDate,
    endDate: isoDate,
  })
  .superRefine(checkDates);
export type CreateSprintInput = z.infer<typeof createSprintSchema>;

export const updateSprintSchema = z
  .object({
    name: sprintNameSchema.optional(),
    goal: goalSchema.nullable().optional(),
    startDate: isoDate.optional(),
    endDate: isoDate.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change')
  .superRefine(checkDates);
export type UpdateSprintInput = z.infer<typeof updateSprintSchema>;

export const listSprintsQuerySchema = z.object({
  workspaceId: z.uuid().optional(),
  status: z.enum(SPRINT_STATUSES).optional(),
});
export type ListSprintsQuery = z.infer<typeof listSprintsQuerySchema>;

export const addSprintTasksSchema = z.object({
  taskIds: z
    .array(z.uuid())
    .min(1, 'Pick at least one task')
    .max(SPRINT_ADD_BATCH_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'The same task is listed twice'),
});
export type AddSprintTasksInput = z.infer<typeof addSprintTasksSchema>;

/**
 * What happens to tasks that are not finished when the sprint is completed:
 * `carryOverTo` = the id of a PLANNED sprint of the same workspace that takes them, or null to send
 * them back to the backlog. It must be said explicitly, so nothing is moved by accident.
 */
export const completeSprintSchema = z.object({ carryOverTo: z.uuid().nullable() });
export type CompleteSprintInput = z.infer<typeof completeSprintSchema>;

// -------------------------------------------------------------- Responses

export interface SprintDto {
  id: string;
  workspaceId: string;
  name: string;
  goal: string | null;
  startDate: string;
  endDate: string;
  status: SprintStatus;
  startedAt: string | null;
  completedAt: string | null;
  createdBy: UserRef;
  createdAt: string;
  /** Tasks in the sprint now (for a completed sprint: in its frozen report). */
  taskCount: number;
  completedCount: number;
  /** Percentage of finished tasks, or null when there is nothing to measure. */
  progress: number | null;
}

/** One day of the burndown chart. `unit` says whether the numbers are story points or task counts. */
export interface BurndownPoint {
  date: string;
  /** Work still open at the END of this day. `null` for days that have not happened yet. */
  remaining: number | null;
  /** Where a perfectly even pace would be. */
  ideal: number;
  /** Everything in the sprint at the end of this day (it grows when tasks are added). */
  scope: number | null;
}

export interface SprintStatsDto {
  sprintId: string;
  total: number;
  completed: number;
  cancelled: number;
  /** Not finished and not cancelled. */
  remaining: number;
  /** Not finished, with a due date before today. */
  overdue: number;
  byStatus: Record<TaskStatus, number>;
  progress: number | null;
  points: { total: number; completed: number; remaining: number; unestimatedTasks: number };
  days: { total: number; elapsed: number; remaining: number };
  unit: 'points' | 'tasks';
  burndown: BurndownPoint[];
}

export interface SprintReportTask {
  taskId: string;
  key: string;
  title: string;
  status: TaskStatus;
  estimate: number | null;
  outcome: SprintTaskOutcome;
  assignees: string[];
}

/** Written once when a sprint is completed and never changed (a database rule enforces it). */
export interface SprintReport {
  version: 1;
  generatedAt: string;
  unit: 'points' | 'tasks';
  /** What was in the sprint when it started, and what was added or removed while it ran. */
  scope: { atStart: number; added: number; removed: number; atEnd: number };
  totals: {
    completed: number;
    carriedOver: number;
    dropped: number;
    points: { planned: number; completed: number };
  };
  carriedOverTo: { id: string; name: string } | null;
  byAssignee: { name: string; completed: number; open: number }[];
  burndown: BurndownPoint[];
  tasks: SprintReportTask[];
}

export interface SprintEventDto {
  id: string;
  type: SprintEventType;
  taskId: string | null;
  actor: UserRef | null;
  /** For task events: the task's key, title and size at that moment. */
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

/** One finished sprint, for the velocity chart. */
export interface VelocityPoint {
  sprintId: string;
  name: string;
  completedAt: string;
  unit: 'points' | 'tasks';
  committed: number;
  completed: number;
}
