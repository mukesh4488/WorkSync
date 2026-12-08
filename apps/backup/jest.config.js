// Unit tests of the backup tool. No database and no network: PostgreSQL and S3 are replaced by
// in-memory fakes; the real thing is exercised by the restore drill (docs/SETUP_GUIDE.md).
module.exports = {
  rootDir: '.',
  testRegex: 'src/.*\\.spec\\.ts$',
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      { tsconfig: '<rootDir>/tsconfig.json', diagnostics: { ignoreCodes: [151002] } },
    ],
  },
  testEnvironment: 'node',
  testTimeout: 30000,
};
