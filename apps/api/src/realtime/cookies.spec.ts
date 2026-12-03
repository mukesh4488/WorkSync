import { readCookie } from '@worksync/shared';

describe('readCookie', () => {
  it('finds a cookie among several', () => {
    expect(readCookie('a=1; ws_access=abc.def; b=2', 'ws_access')).toBe('abc.def');
  });
  it('returns nothing for a missing header or cookie', () => {
    expect(readCookie(undefined, 'x')).toBeUndefined();
    expect(readCookie('', 'x')).toBeUndefined();
    expect(readCookie('a=1', 'x')).toBeUndefined();
  });
  it('does not match a cookie whose name merely ends with the wanted name', () => {
    expect(readCookie('evil_ws_access=bad', 'ws_access')).toBeUndefined();
  });
  it('decodes percent-encoding and strips quotes, and survives bad encoding', () => {
    expect(readCookie('a="x%20y"', 'a')).toBe('x y');
    expect(readCookie('a=%E0%A4%A', 'a')).toBe('%E0%A4%A');
  });
  it('keeps "=" characters inside the value', () => {
    expect(readCookie('a=b=c', 'a')).toBe('b=c');
  });
});
