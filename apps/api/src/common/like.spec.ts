import { escapeLike } from './like';

describe('escapeLike', () => {
  it('escapes the SQL wildcard characters', () => {
    expect(escapeLike('100%')).toBe('100\\%');
    expect(escapeLike('a_b')).toBe('a\\_b');
    expect(escapeLike('back\\slash')).toBe('back\\\\slash');
  });
  it('leaves ordinary text alone', () => {
    expect(escapeLike('Fix login bug-12')).toBe('Fix login bug-12');
  });
});
