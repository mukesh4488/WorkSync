import { closestCorners, pointerWithin, type CollisionDetection } from '@dnd-kit/core';
import { COLUMN_PREFIX } from './board-logic';

/**
 * Which drop target is the card over? Whatever is UNDER THE POINTER wins (a card beats the
 * column it sits in). Only if the pointer is over nothing (or when using the keyboard, which has
 * no pointer) do we fall back to "closest corners". The default strategy alone picks the nearest
 * card to the dragged card's corners, which with side-by-side columns often means the wrong column.
 */
export const boardCollision: CollisionDetection = (args) => {
  const underPointer = pointerWithin(args);
  const cards = underPointer.filter((hit) => !String(hit.id).startsWith(COLUMN_PREFIX));
  if (cards.length > 0) return cards;
  if (underPointer.length > 0) return underPointer;
  return closestCorners(args);
};
