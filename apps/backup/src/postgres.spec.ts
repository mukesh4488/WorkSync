import { connectionEnv, parseDatabaseUrl, PostgresTools } from './postgres';
import { ConfigError } from './errors';

describe('PostgreSQL connection', () => {
  const url =
    'postgresql://work%20sync:p%40ss%2Fw0rd@db.internal:5433/ws?schema=public&sslmode=require';

  it('splits the URL (decoding it) and drops Prisma-only parameters', () => {
    expect(parseDatabaseUrl(url)).toEqual({
      host: 'db.internal',
      port: '5433',
      user: 'work sync',
      password: 'p@ss/w0rd',
      database: 'ws',
      sslmode: 'require',
    });
  });
  it('passes the connection in PG* variables so no password is ever on a command line', () => {
    const env = connectionEnv(parseDatabaseUrl(url), { PATH: '/bin', SECRET_OTHER: 'x' });
    expect(env).toMatchObject({
      PGHOST: 'db.internal',
      PGPORT: '5433',
      PGUSER: 'work sync',
      PGPASSWORD: 'p@ss/w0rd',
      PGDATABASE: 'ws',
      PGSSLMODE: 'require',
    });
    expect(env['SECRET_OTHER']).toBeUndefined(); // the tools see nothing else of the environment
  });
  it('rejects things that are not PostgreSQL URLs, without echoing them', () => {
    expect(() => parseDatabaseUrl('mysql://u:p@h/db')).toThrow(ConfigError);
    expect(() => parseDatabaseUrl('postgresql://u:p@h')).toThrow(/database name/);
    try {
      parseDatabaseUrl('not a url with secret-token');
    } catch (error) {
      expect((error as Error).message).not.toContain('secret-token');
    }
  });
  it('describes the database without its password', () => {
    expect(new PostgresTools(url).description).toBe('db.internal:5433/ws');
  });
  it('reports a missing tool as an error instead of hanging', async () => {
    const tools = new PostgresTools(url, {
      pgDump: '/nonexistent/pg_dump',
      pgRestore: 'x',
      psql: '/nonexistent/psql',
    });
    await expect(tools.serverVersion()).rejects.toThrow(/could not start/);
    const stream = tools.dump();
    await expect(
      (async () => {
        for await (const chunk of stream) void chunk;
      })(),
    ).rejects.toThrow(/could not start/);
  });
});
