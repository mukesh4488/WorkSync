// Runs before every e2e test file: points the app at the TEST database and quiets logging.
import { getTestDatabaseUrl } from './test-database';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = getTestDatabaseUrl();
process.env.LOG_LEVEL = 'silent';
// Switches on idempotent refresh recovery (ADR-035, point 9) for the tests that exercise it.
process.env.REFRESH_RECOVERY_SECRET ??= 'test-only-refresh-recovery-secret-0123456789';
// Tests use their own storage bucket so real uploaded files are never touched.
process.env.S3_BUCKET = 'worksync-test-files';
if (process.env.THROTTLE_DISABLED === undefined) process.env.THROTTLE_DISABLED = 'true';
