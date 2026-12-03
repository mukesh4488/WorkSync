/**
 * Kanban ordering. Each task has a numeric `position`; a column is shown in ascending order.
 * Dropping a card between two others gives it the average of its neighbours' positions, so
 * moving one card never needs to rewrite the others.
 */

export const POSITION_GAP = 1000;
/** If two neighbours get closer than this, the column is renumbered (floating point has limits). */
export const MIN_GAP = 1e-6;

export interface PositionedItem {
  id: string;
  position: number;
}

export type PositionResult =
  { kind: 'position'; value: number } | { kind: 'rebalance'; orderedIds: string[] };

/**
 * @param column the OTHER tasks in the destination column, already sorted by position (ascending)
 * @param movingId the task being moved (placed in the returned order when rebalancing)
 * @param afterId the task that should end up directly above (wins if both are given)
 * @param beforeId the task that should end up directly below
 * @returns the new position, or "rebalance" with the full new order when there is no room
 * @throws Error('NEIGHBOUR_NOT_FOUND') if the requested neighbour is not in the column
 */
export function computePosition(
  column: PositionedItem[],
  movingId: string,
  afterId?: string | null,
  beforeId?: string | null,
): PositionResult {
  let index: number; // the new slot: the moving task goes BEFORE column[index]
  if (afterId) {
    const i = column.findIndex((t) => t.id === afterId);
    if (i === -1) throw new Error('NEIGHBOUR_NOT_FOUND');
    index = i + 1;
  } else if (beforeId) {
    const i = column.findIndex((t) => t.id === beforeId);
    if (i === -1) throw new Error('NEIGHBOUR_NOT_FOUND');
    index = i;
  } else {
    index = column.length; // no neighbour given: bottom of the column
  }

  const above = index > 0 ? column[index - 1]!.position : undefined;
  const below = index < column.length ? column[index]!.position : undefined;

  let value: number;
  if (above !== undefined && below !== undefined) value = (above + below) / 2;
  else if (above !== undefined) value = above + POSITION_GAP;
  else if (below !== undefined) value = below - POSITION_GAP;
  else value = POSITION_GAP; // empty column

  const tooClose =
    (above !== undefined && value - above < MIN_GAP) ||
    (below !== undefined && below - value < MIN_GAP);
  if (tooClose) {
    const orderedIds = column.map((t) => t.id);
    orderedIds.splice(index, 0, movingId);
    return { kind: 'rebalance', orderedIds };
  }
  return { kind: 'position', value };
}
