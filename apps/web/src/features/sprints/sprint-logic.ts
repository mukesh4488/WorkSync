import {
  sprintDayCount,
  TASK_STATUS_ORDER,
  type SprintDto,
  type SprintEventType,
  type SprintStatus,
  type TaskPriority,
  type TaskStatus,
  type TaskSummaryDto,
} from '@worksync/shared';

export const SPRINT_STATUS_LABELS: Record<SprintStatus, string> = {
  PLANNED: 'Planned',
  ACTIVE: 'Active',
  COMPLETED: 'Completed',
};

const PRIORITY_RANK: Record<TaskPriority, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

/**
 * Cards in one sprint-board column. A sprint mixes tasks from several projects, and task order
 * is kept per project, so a manual order would be meaningless here: most urgent first, then
 * by task number inside the same project.
 */
export function sortForSprintBoard(tasks: TaskSummaryDto[]): TaskSummaryDto[] {
  return [...tasks].sort(
    (a, b) =>
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      a.projectKey.localeCompare(b.projectKey) ||
      a.number - b.number,
  );
}

export function groupForSprintBoard(tasks: TaskSummaryDto[]): Record<TaskStatus, TaskSummaryDto[]> {
  const groups = Object.fromEntries(TASK_STATUS_ORDER.map((s) => [s, []])) as unknown as Record<
    TaskStatus,
    TaskSummaryDto[]
  >;
  for (const task of tasks) groups[task.status].push(task);
  for (const status of TASK_STATUS_ORDER) groups[status] = sortForSprintBoard(groups[status]);
  return groups;
}

/** The list page shows running work first, then what is coming, then history. */
export function groupSprints(sprints: SprintDto[]): Record<SprintStatus, SprintDto[]> {
  const byStart = (a: SprintDto, b: SprintDto) => a.startDate.localeCompare(b.startDate);
  return {
    ACTIVE: sprints.filter((s) => s.status === 'ACTIVE').sort(byStart),
    PLANNED: sprints.filter((s) => s.status === 'PLANNED').sort(byStart),
    COMPLETED: sprints.filter((s) => s.status === 'COMPLETED').sort((a, b) => -byStart(a, b)),
  };
}

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00.000Z`) / 86_400_000;

/** "4 days left", "Ends today", "2 days overdue", "Starts in 3 days"… */
export function sprintTiming(sprint: SprintDto, today: string): string {
  if (sprint.status === 'COMPLETED') return 'Completed';
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (today < sprint.startDate && sprint.status === 'PLANNED') {
    return `Starts in ${plural(dayNumber(sprint.startDate) - dayNumber(today), 'day')}`;
  }
  const left = dayNumber(sprint.endDate) - dayNumber(today);
  if (left > 0) return `${plural(left, 'day')} left`;
  if (left === 0) return 'Ends today';
  return `${plural(-left, 'day')} past the end date`;
}

export const sprintLength = (sprint: SprintDto) => sprintDayCount(sprint.startDate, sprint.endDate);

/** Planned sprints a finished sprint's unfinished work can move into (same workspace, not itself). */
export function carryOverChoices(all: SprintDto[], sprint: SprintDto): SprintDto[] {
  return all
    .filter(
      (s) => s.status === 'PLANNED' && s.workspaceId === sprint.workspaceId && s.id !== sprint.id,
    )
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}

/** One line of the sprint history, in plain English. */
export function describeSprintEvent(
  type: SprintEventType,
  metadata: Record<string, unknown> | null,
): string {
  const key = typeof metadata?.key === 'string' ? metadata.key : 'a task';
  const title = typeof metadata?.title === 'string' ? ` “${metadata.title}”` : '';
  switch (type) {
    case 'CREATED':
      return 'created the sprint';
    case 'STARTED':
      return 'started the sprint';
    case 'COMPLETED':
      return 'completed the sprint';
    case 'TASK_ADDED':
      return typeof metadata?.carriedOverFrom === 'string'
        ? `carried ${key}${title} over from “${metadata.carriedOverFrom}”`
        : `added ${key}${title}`;
    case 'TASK_REMOVED':
      return `removed ${key}${title}`;
    case 'TASK_CARRIED_OVER':
      return `carried ${key}${title} over to “${String(metadata?.to ?? 'the next sprint')}”`;
  }
}
