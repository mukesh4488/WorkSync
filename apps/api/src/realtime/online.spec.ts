import { OnlineTracker } from './online';

describe('OnlineTracker', () => {
  it('counts a person once however many tabs they have open', () => {
    const t = new OnlineTracker();
    expect(t.add('org', 'ann', 's1')).toBe(true); // newly online
    expect(t.add('org', 'ann', 's2')).toBe(false); // second tab
    expect(t.usersIn('org')).toEqual(['ann']);
  });

  it('goes offline only when the last connection closes', () => {
    const t = new OnlineTracker();
    t.add('org', 'ann', 's1');
    t.add('org', 'ann', 's2');
    expect(t.remove('org', 'ann', 's1')).toBe(false);
    expect(t.usersIn('org')).toEqual(['ann']);
    expect(t.remove('org', 'ann', 's2')).toBe(true);
    expect(t.usersIn('org')).toEqual([]);
  });

  it('keeps organizations apart', () => {
    const t = new OnlineTracker();
    t.add('org1', 'ann', 's1');
    t.add('org2', 'bob', 's2');
    expect(t.usersIn('org1')).toEqual(['ann']);
    expect(t.usersIn('org2')).toEqual(['bob']);
    expect(t.usersIn('org3')).toEqual([]);
  });

  it('ignores removing a connection that was never counted', () => {
    const t = new OnlineTracker();
    t.add('org', 'ann', 's1');
    expect(t.remove('org', 'ann', 'unknown')).toBe(false);
    expect(t.remove('other', 'ann', 's1')).toBe(false);
    expect(t.usersIn('org')).toEqual(['ann']);
  });

  it('lists every organization a connection was counted in', () => {
    const t = new OnlineTracker();
    t.add('org1', 'ann', 's1');
    t.add('org2', 'ann', 's1');
    t.add('org2', 'bob', 's2');
    expect(
      t.organizationsOf('s1').sort((a, b) => a.organizationId.localeCompare(b.organizationId)),
    ).toEqual([
      { organizationId: 'org1', userId: 'ann' },
      { organizationId: 'org2', userId: 'ann' },
    ]);
  });
});
