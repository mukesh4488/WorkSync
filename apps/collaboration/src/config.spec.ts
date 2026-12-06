import { loadConfig } from './config';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_ACCESS_SECRET: 'a-very-long-random-secret-with-over-32-chars',
};

describe('collaboration settings', () => {
  it('applies defaults', () => {
    const c = loadConfig(valid);
    expect(c.COLLABORATION_PORT).toBe(4001);
    expect(c.WEB_ORIGIN).toBe('http://localhost:5173');
    expect(c.COLLABORATION_ADDRESS).toBe('127.0.0.1');
    expect(c.LOG_LEVEL).toBe('info');
  });
  it('accepts a log level and refuses an unknown one', () => {
    expect(loadConfig({ ...valid, LOG_LEVEL: 'warn' }).LOG_LEVEL).toBe('warn');
    expect(() => loadConfig({ ...valid, LOG_LEVEL: 'verbose' })).toThrow(/LOG_LEVEL/);
  });
  it('refuses to start without a database or with a short secret', () => {
    expect(() => loadConfig({ JWT_ACCESS_SECRET: valid.JWT_ACCESS_SECRET })).toThrow(
      /DATABASE_URL/,
    );
    expect(() => loadConfig({ ...valid, JWT_ACCESS_SECRET: 'short' })).toThrow(/JWT_ACCESS_SECRET/);
  });
  it('checks the port and origin', () => {
    expect(() => loadConfig({ ...valid, COLLABORATION_PORT: '99999' })).toThrow(
      /COLLABORATION_PORT/,
    );
    expect(() => loadConfig({ ...valid, WEB_ORIGIN: 'nope' })).toThrow(/WEB_ORIGIN/);
    expect(loadConfig({ ...valid, COLLABORATION_PORT: '4100' }).COLLABORATION_PORT).toBe(4100);
  });
});
