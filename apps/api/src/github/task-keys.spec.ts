import { parseTaskKeys } from '@worksync/shared';

describe('parseTaskKeys', () => {
  const keys = (text: string | null) =>
    parseTaskKeys(text).map((k) => `${k.projectKey}-${k.number}`);

  it('finds keys in titles and branch names, in any case', () => {
    expect(keys('WS-12: fix the login')).toEqual(['WS-12']);
    expect(keys('feature/ws-12-login-form')).toEqual(['WS-12']);
    expect(keys('Fixes API-3 and WEB-40')).toEqual(['API-3', 'WEB-40']);
    expect(keys('(PT-7)')).toEqual(['PT-7']);
  });

  it('removes duplicates and keeps the order', () => {
    expect(keys('WS-1 ws-1 WS-2 WS-1')).toEqual(['WS-1', 'WS-2']);
  });

  it('does not read keys out of longer words or numbers', () => {
    expect(keys('XWS-12abc')).toEqual([]);
    expect(keys('WS-0')).toEqual([]);
    expect(keys('v1.2-3')).toEqual([]);
    expect(keys('A-1')).toEqual([]); // keys have at least 2 characters
  });

  it('handles empty input and limits how many it returns', () => {
    expect(keys(null)).toEqual([]);
    expect(keys('')).toEqual([]);
    const many = Array.from({ length: 50 }, (_, i) => `WS-${i + 1}`).join(' ');
    expect(parseTaskKeys(many)).toHaveLength(10);
  });
});
