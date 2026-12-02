// Runs before every e2e test file: points the app at the TEST database and quiets logging.
import { getTestDatabaseUrl } from './test-database';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = getTestDatabaseUrl();
process.env.LOG_LEVEL = 'silent';
if (process.env.THROTTLE_DISABLED === undefined) process.env.THROTTLE_DISABLED = 'true';
