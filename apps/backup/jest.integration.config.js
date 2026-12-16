// Integration tests of the backup tool's maintenance lock (ADR-041, decision 11(a)). They need a real
// PostgreSQL server and the PostgreSQL client programs (psql, pg_dump, pg_restore): the lock lives in the
// database and is held by a psql session, so a fake proves nothing. They create and drop their own
// disposable databases (worksync_lock_*) and never touch the application's database.
module.exports = {
  rootDir: 'integration',
  testRegex: '.*\\.integration-spec\\.ts$',
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      { tsconfig: '<rootDir>/../tsconfig.json', diagnostics: { ignoreCodes: [151002] } },
    ],
  },
  testEnvironment: 'node',
  testTimeout: 60000,
};
