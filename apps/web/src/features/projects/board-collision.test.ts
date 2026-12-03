import type { ClientRect, Collision, CollisionDescriptor, DroppableContainer } from '@dnd-kit/core';
import { describe, expect, it } from 'vitest';
import { boardCollision } from './board-collision';

const rect = (left: number, top: number, width: number, height: number): ClientRect => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

function run(opts: {
  pointer: { x: number; y: number } | null;
  dragged: ClientRect;
  targets: Record<string, ClientRect>;
}) {
  const droppableRects = new Map(Object.entries(opts.targets));
  const droppableContainers = Object.keys(opts.targets).map(
    (id) => ({ id, disabled: false }) as unknown as DroppableContainer,
  );
  return boardCollision({
    active: { id: 'dragged' } as never,
    collisionRect: opts.dragged,
    droppableRects,
    droppableContainers,
    pointerCoordinates: opts.pointer,
  } as never) as (Collision | CollisionDescriptor)[];
}

// Three side-by-side columns, each holding one card. (x ranges: A 0-300, B 320-620, C 640-940)
const targets = {
  'col:TODO': rect(0, 0, 300, 400),
  'col:IN_PROGRESS': rect(320, 0, 300, 400),
  'col:IN_REVIEW': rect(640, 0, 300, 400),
  cardA: rect(10, 50, 280, 80),
  cardB: rect(330, 50, 280, 80),
  cardC: rect(650, 50, 280, 80),
};

describe('boardCollision', () => {
  it('picks the card under the pointer, even when another column’s card is nearer the dragged card’s corners', () => {
    // The dragged card (wide, held by its left side) overlaps column C's card the most,
    // but the pointer is over column B's card. B must win.
    const result = run({
      pointer: { x: 400, y: 90 },
      dragged: rect(450, 60, 290, 80),
      targets,
    });
    expect(result[0]?.id).toBe('cardB');
  });

  it('prefers a card over the column it sits in', () => {
    const result = run({ pointer: { x: 50, y: 90 }, dragged: rect(20, 60, 290, 80), targets });
    expect(result.map((r) => r.id)).toEqual(['cardA']);
  });

  it('uses the column when the pointer is over empty column space', () => {
    const result = run({ pointer: { x: 400, y: 300 }, dragged: rect(380, 250, 290, 80), targets });
    expect(result[0]?.id).toBe('col:IN_PROGRESS');
  });

  it('falls back to the closest target when there is no pointer (keyboard dragging)', () => {
    const result = run({ pointer: null, dragged: rect(330, 55, 280, 80), targets });
    expect(result[0]?.id).toBe('cardB');
  });
});
