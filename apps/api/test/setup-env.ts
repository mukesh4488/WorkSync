// Runs before every e2e test file: points the app at the TEST database and quiets logging.
import { getTestDatabaseUrl } from './test-database';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = getTestDatabaseUrl();
process.env.LOG_LEVEL = 'silent';
// Tests use their own storage bucket so real uploaded files are never touched.
process.env.S3_BUCKET = 'worksync-test-files';
if (process.env.THROTTLE_DISABLED === undefined) process.env.THROTTLE_DISABLED = 'true';
