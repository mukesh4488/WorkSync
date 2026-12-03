import { TASK_STATUS_ORDER, type TaskStatus, type TaskSummaryDto } from '@worksync/shared';

/** Droppable ids for the (possibly empty) column areas. Task cards use their own ids. */
export const COLUMN_PREFIX = 'col:';
const GAP = 1000;

export function groupByStatus(tasks: TaskSummaryDto[]): Record<TaskStatus, TaskSummaryDto[]> {
  const columns = Object.fromEntries(
    TASK_STATUS_ORDER.map((s) => [s, [] as TaskSummaryDto[]]),
  ) as Record<TaskStatus, TaskSummaryDto[]>;
  for (const task of [...tasks].sort((a, b) => a.position - b.position || a.number - b.number)) {
    columns[task.status].push(task);
  }
  return columns;
}

export interface DropResult {
  status: TaskStatus;
  /** The card that should end up directly above the dropped card. */
  afterTaskId?: string;
  /** The card that should end up directly below it (used when there is no "after"). */
  beforeTaskId?: string;
  /** Position to show immediately, before the server confirms. The server picks the real one. */
  localPosition: number;
}

/**
 * Works out what a drag-and-drop means. `overId` is either a card id (dropped on a card) or
 * "col:STATUS" (dropped on a column's empty area = bottom of that column).
 * Returns null when the card would end up exactly where it already is.
 */
export function computeDrop(
  tasks: TaskSummaryDto[],
  activeId: string,
  overId: string,
): DropResult | null {
  const active = tasks.find((t) => t.id === activeId);
  if (!active) return null;
  const columns = groupByStatus(tasks);

  if (overId.startsWith(COLUMN_PREFIX)) {
    const status = overId.slice(COLUMN_PREFIX.length) as TaskStatus;
    if (!(status in columns)) return null;
    const all = columns[status];
    const others = all.filter((t) => t.id !== activeId);
    if (active.status === status && all.at(-1)?.id === activeId) return null; // already at the bottom
    const last = others.at(-1);
    return { status, afterTaskId: last?.id, localPosition: last ? last.position + GAP : GAP };
  }

  const over = tasks.find((t) => t.id === overId);
  if (!over || over.id === activeId) return null;
  const status = over.status;
  const all = columns[status];
  const others = all.filter((t) => t.id !== activeId);
  const sameColumn = active.status === status;
  const movingDown =
    sameColumn && all.findIndex((t) => t.id === activeId) < all.findIndex((t) => t.id === over.id);
  const at = others.findIndex((t) => t.id === over.id);

  if (movingDown) {
    const next = others[at + 1];
    return {
      status,
      afterTaskId: over.id,
      localPosition: next ? (over.position + next.position) / 2 : over.position + GAP,
    };
  }
  const prev = others[at - 1];
  return {
    status,
    beforeTaskId: over.id,
    localPosition: prev ? (prev.position + over.position) / 2 : over.position - GAP,
  };
}
