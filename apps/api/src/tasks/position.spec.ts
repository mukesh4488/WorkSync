import { computePosition, MIN_GAP, POSITION_GAP } from './position';

const col = (...positions: number[]) =>
  positions.map((position, i) => ({ id: `t${i + 1}`, position }));

describe('computePosition (Kanban ordering)', () => {
  it('puts the first card in an empty column at the base position', () => {
    expect(computePosition([], 'm')).toEqual({ kind: 'position', value: POSITION_GAP });
  });

  it('adds to the bottom when no neighbour is given', () => {
    expect(computePosition(col(1000, 2000), 'm')).toEqual({ kind: 'position', value: 3000 });
  });

  it('places a card between two neighbours (after the first)', () => {
    expect(computePosition(col(1000, 2000, 3000), 'm', 't1')).toEqual({
      kind: 'position',
      value: 1500,
    });
  });

  it('places a card at the very top using "before the first"', () => {
    expect(computePosition(col(1000, 2000), 'm', null, 't1')).toEqual({
      kind: 'position',
      value: 0,
    });
  });

  it('places a card between two neighbours using "before"', () => {
    expect(computePosition(col(1000, 2000), 'm', null, 't2')).toEqual({
      kind: 'position',
      value: 1500,
    });
  });

  it('puts a card after the last one at the bottom', () => {
    expect(computePosition(col(1000, 2000), 'm', 't2')).toEqual({ kind: 'position', value: 3000 });
  });

  it('lets "after" win when both neighbours are given (stale clients stay safe)', () => {
    expect(computePosition(col(1000, 2000, 3000), 'm', 't1', 't3')).toEqual({
      kind: 'position',
      value: 1500,
    });
  });

  it('rejects a neighbour that is not in the column', () => {
    expect(() => computePosition(col(1000), 'm', 'nope')).toThrow('NEIGHBOUR_NOT_FOUND');
    expect(() => computePosition(col(1000), 'm', null, 'nope')).toThrow('NEIGHBOUR_NOT_FOUND');
  });

  it('asks for a renumber when neighbours are too close together', () => {
    const tight = col(1000, 1000 + MIN_GAP / 10);
    const result = computePosition(tight, 'm', 't1');
    expect(result).toEqual({ kind: 'rebalance', orderedIds: ['t1', 'm', 't2'] });
  });

  it('keeps the order stable after many insertions at the same spot', () => {
    let column = col(1000, 2000);
    for (let i = 0; i < 20; i++) {
      const r = computePosition(column, `n${i}`, 't1');
      if (r.kind === 'rebalance') {
        column = r.orderedIds.map((id, k) => ({ id, position: (k + 1) * POSITION_GAP }));
        continue;
      }
      column = [...column, { id: `n${i}`, position: r.value }].sort(
        (a, b) => a.position - b.position,
      );
    }
    expect(column[0]!.id).toBe('t1');
    expect(column.at(-1)!.id).toBe('t2');
    expect(new Set(column.map((c) => c.position)).size).toBe(column.length); // no ties
  });
});
