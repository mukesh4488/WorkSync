import type { BurndownPoint, TaskStatus } from '@worksync/shared';

const DAY_MS = 86_400_000;

export interface BurndownEvent {
  type: 'TASK_ADDED' | 'TASK_REMOVED';
  taskId: string;
  at: Date;
}
export interface StatusChange {
  at: Date;
  from: string | null;
  to: string | null;
}
export interface BurndownInput {
  /** Inclusive, as YYYY-MM-DD. */
  startDate: string;
  endDate: string;
  /** The last day that has actually happened (usually today). Later days get `null`. */
  asOf: string;
  unit: 'points' | 'tasks';
  /** Add/remove history of the sprint, oldest first. */
  events: BurndownEvent[];
  /** What each task is like NOW. A task that no longer exists is simply left out. */
  tasks: Map<string, { estimate: number | null; status: TaskStatus }>;
  /** Status changes per task from the task history, oldest first. */
  statusChanges: Map<string, StatusChange[]>;
}

const dayMs = (day: string) => Date.parse(`${day}T00:00:00.000Z`);

/** The status a task had at a moment, worked out from its history. */
export function statusAt(
  current: TaskStatus,
  changes: StatusChange[] | undefined,
  moment: number,
): string {
  if (!changes || changes.length === 0) return current;
  let last: StatusChange | undefined;
  for (const c of changes) {
    if (c.at.getTime() <= moment) last = c;
    else break;
  }
  if (last) return last.to ?? current;
  return changes[0]!.from ?? current; // before its first recorded change
}

/**
 * One point per day of the sprint. For every day we replay "who was in the sprint at the end of
 * that day" and "what status did they have then", so the chart tells the truth even when tasks
 * were added mid-sprint, removed, reopened or cancelled. Cancelled work counts as neither scope
 * nor remaining. Days that have not happened yet only carry the ideal line.
 */
export function buildBurndown(input: BurndownInput): BurndownPoint[] {
  const first = dayMs(input.startDate);
  const last = dayMs(input.endDate);
  const days = Math.round((last - first) / DAY_MS) + 1;
  if (days < 1) return [];
  const weight = (taskId: string) => {
    const t = input.tasks.get(taskId);
    if (!t) return 0;
    return input.unit === 'points' ? (t.estimate ?? 0) : 1;
  };

  const members = new Set<string>();
  let cursor = 0;
  const measure = (cutoff: number) => {
    while (cursor < input.events.length && input.events[cursor]!.at.getTime() <= cutoff) {
      const e = input.events[cursor++]!;
      if (e.type === 'TASK_ADDED') members.add(e.taskId);
      else members.delete(e.taskId);
    }
    let scope = 0;
    let remaining = 0;
    for (const id of members) {
      const t = input.tasks.get(id);
      if (!t) continue;
      const status = statusAt(t.status, input.statusChanges.get(id), cutoff);
      if (status === 'CANCELLED') continue;
      scope += weight(id);
      if (status !== 'COMPLETED') remaining += weight(id);
    }
    return { scope, remaining };
  };

  const lastActual = dayMs(input.asOf);
  const points: BurndownPoint[] = [];
  let initial = 0;
  for (let i = 0; i < days; i++) {
    const day = first + i * DAY_MS;
    const m = measure(day + DAY_MS - 1);
    if (i === 0) initial = m.scope;
    const ideal = days === 1 ? 0 : round(initial * (1 - i / (days - 1)));
    const happened = day <= lastActual;
    points.push({
      date: new Date(day).toISOString().slice(0, 10),
      remaining: happened ? m.remaining : null,
      ideal,
      scope: happened ? m.scope : null,
    });
  }
  return points;
}

const round = (n: number) => Math.round(n * 100) / 100;
