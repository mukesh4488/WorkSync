import { PresenceTracker } from './presence';

const ann = { id: 'u1', name: 'Ann', avatarUrl: null };
const bob = { id: 'u2', name: 'Bob', avatarUrl: null };
const entry = (user = ann, projectId = 'p1', organizationId = 'o1') => ({
  organizationId,
  projectId,
  user,
});

describe('PresenceTracker', () => {
  it('lists each person once, even with two tabs open', () => {
    const t = new PresenceTracker();
    t.join('s1', entry(ann));
    t.join('s2', entry(ann));
    t.join('s3', entry(bob));
    expect(t.usersIn('p1').map((u) => u.name)).toEqual(['Ann', 'Bob']);
  });

  it('keeps a person listed until their LAST tab leaves', () => {
    const t = new PresenceTracker();
    t.join('s1', entry(ann));
    t.join('s2', entry(ann));
    expect(t.leave('s1')).toBe('p1');
    expect(t.usersIn('p1')).toHaveLength(1);
    t.leave('s2');
    expect(t.usersIn('p1')).toEqual([]);
  });

  it('moves a connection to another project and reports where it was', () => {
    const t = new PresenceTracker();
    expect(t.join('s1', entry(ann, 'p1'))).toBeNull();
    expect(t.join('s1', entry(ann, 'p2'))).toBe('p1');
    expect(t.usersIn('p1')).toEqual([]);
    expect(t.usersIn('p2')).toHaveLength(1);
  });

  it('shows the task someone has open, and clears it when they go back to the board', () => {
    const t = new PresenceTracker();
    t.join('s1', entry(ann));
    expect(t.focusTask('s1', 't1')).toBe('p1');
    expect(t.usersIn('p1')[0]!.taskId).toBe('t1');
    t.focusTask('s1', null);
    expect(t.usersIn('p1')[0]!.taskId).toBeNull();
  });

  it('ignores focus and leave for unknown connections', () => {
    const t = new PresenceTracker();
    expect(t.focusTask('nope', 't1')).toBeNull();
    expect(t.leave('nope')).toBeNull();
  });

  it('finds the connections of a user inside one organization only', () => {
    const t = new PresenceTracker();
    t.join('s1', entry(ann, 'p1', 'o1'));
    t.join('s2', entry(ann, 'p9', 'o2'));
    expect(t.socketsOf('u1', 'o1')).toEqual(['s1']);
    expect(t.socketsOf('u1', 'o3')).toEqual([]);
  });

  it('sorts people by name so the list does not jump around', () => {
    const t = new PresenceTracker();
    t.join('s1', entry(bob));
    t.join('s2', entry(ann));
    expect(t.usersIn('p1').map((u) => u.name)).toEqual(['Ann', 'Bob']);
  });
});
