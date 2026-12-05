import { z } from 'zod';
import type { TaskPriority, TaskStatus } from './enums';

// ================================================================================================
// Analytics (Phase 12). Read-only numbers computed from the real tables at request time.
//
// Two kinds of numbers, never mixed:
//   - SNAPSHOT: tasks as they are NOW (counts by status and priority, overdue, workload).
//     The date range does not change them.
//   - ACTIVITY: what happened inside the date range (created, completed, how long it took).
// Archived projects are left out, unless one is picked on purpose.
// ================================================================================================

const isoDate = z.iso.date('Use the format YYYY-MM-DD');

/** The longest range a request may ask for (keeps every query bounded). */
export const ANALYTICS_MAX_DAYS = 366;
/** The range used when none is given: the last 30 days, today included (UTC). */
export const ANALYTICS_DEFAULT_DAYS = 30;

export const analyticsQuerySchema = z
  .strictObject({
    workspaceId: z.uuid().optional(),
    projectId: z.uuid().optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    path: ['from'],
    message: 'The start date must not be after the end date',
  })
  .refine(
    (q) =>
      !q.from || !q.to || (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 < ANALYTICS_MAX_DAYS,
    { path: ['to'], message: `Choose at most ${ANALYTICS_MAX_DAYS} days` },
  );
export type AnalyticsQuery = z.infer<typeof analyticsQuerySchema>;

export interface AnalyticsScopeDto {
  workspaceId: string | null;
  projectId: string | null;
  /** Both ends included, as YYYY-MM-DD (UTC days). */
  from: string;
  to: string;
}

export interface TaskAnalyticsSummary {
  total: number;
  /** Not completed and not cancelled. */
  open: number;
  completed: number;
  cancelled: number;
  /** Open, with a due date before today. */
  overdue: number;
  /** Completed out of everything that is not cancelled, in percent. Null when there is nothing. */
  completionRate: number | null;
}

export interface TaskWorkloadRow {
  userId: string;
  name: string;
  open: number;
  overdue: number;
}

export interface TaskSeriesPoint {
  /** A UTC day, YYYY-MM-DD. */
  date: string;
  created: number;
  completed: number;
}

export interface TaskAnalyticsDto {
  scope: AnalyticsScopeDto;
  summary: TaskAnalyticsSummary;
  byStatus: Record<TaskStatus, number>;
  byPriority: Record<TaskPriority, number>;
  /**
   * Open tasks per person (a task with two assignees counts once for each), busiest first, at
   * most 20 people. `unassigned` counts open tasks nobody is assigned to.
   */
  workload: { people: TaskWorkloadRow[]; unassigned: number; truncated: boolean };
  /** One point for every day of the range, including days with nothing. */
  series: TaskSeriesPoint[];
  /** Tasks completed inside the range, and the average days from creation to completion. */
  cycle: { completedInRange: number; averageDays: number | null };
}

// ----------------------------------------------------------------------------- Sprints

/** One sprint in the analytics, with numbers that mean the same for every status. */
export interface SprintAnalyticsRow {
  id: string;
  name: string;
  workspaceId: string;
  status: 'PLANNED' | 'ACTIVE' | 'COMPLETED';
  startDate: string;
  endDate: string;
  completedAt: string | null;
  /** Tasks that count (cancelled ones do not), and how many of them are completed. */
  tasks: { planned: number; completed: number };
  /** The same in story points (tasks without an estimate count as 0 points). */
  points: { planned: number; completed: number };
  /** Completed out of planned tasks, in percent. Null when nothing is planned. */
  completionRate: number | null;
  /** Only for completed sprints (null before): what happened to unfinished work. */
  carriedOver: number | null;
  dropped: number | null;
  /** Only for completed sprints, and only without a project filter: scope changes while it ran. */
  scopeChange: { added: number; removed: number } | null;
}

export interface SprintAnalyticsDto {
  scope: AnalyticsScopeDto;
  /** Sprints that overlap the date range (they start on or before its end, end on or after its start). */
  counts: { total: number; planned: number; active: number; completed: number };
  /**
   * Over the COMPLETED sprints in the list only (planned and active ones are unfinished, so they
   * would only drag the averages down). Velocity = story points completed per sprint.
   */
  completed: {
    tasksPlanned: number;
    tasksCompleted: number;
    completionRate: number | null;
    pointsPlanned: number;
    pointsCompleted: number;
    averageVelocityPoints: number | null;
    averageVelocityTasks: number | null;
    carriedOver: number;
    dropped: number;
  };
  /** Oldest first, at most 200. */
  sprints: SprintAnalyticsRow[];
  truncated: boolean;
}

// --------------------------------------------------------------------------- Workflows

export type WorkflowRunStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'SKIPPED';

export interface WorkflowAnalyticsRow {
  workflowId: string;
  name: string;
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  /** Succeeded out of succeeded + failed, in percent. Null when none of them finished. */
  successRate: number | null;
}

export interface WorkflowSeriesPoint {
  date: string;
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
}

export interface WorkflowAnalyticsDto {
  scope: AnalyticsScopeDto;
  summary: {
    /** Runs started (created) inside the range. */
    total: number;
    byStatus: Record<WorkflowRunStatus, number>;
    /** Ran to an end that is a success or a failure (skipped runs and unfinished runs are not). */
    finished: number;
    successRate: number | null;
    failureRate: number | null;
    /** From the first attempt to the end, over succeeded and failed runs that have both times. */
    duration: { averageMs: number | null; measured: number };
  };
  /** Busiest first, at most 20. */
  workflows: WorkflowAnalyticsRow[];
  truncated: boolean;
  /** One point for every day of the range, including days with nothing. */
  series: WorkflowSeriesPoint[];
}
