import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { Client } from 'pg';
import { getAdminDatabaseUrl, getTestDatabaseUrl, ROOT_DIR, TEST_DB_NAME } from './test-database';

/** Runs once before all e2e tests: creates worksync_test if needed and applies migrations. */
export default async function globalSetup(): Promise<void> {
  const admin = new Client({ connectionString: getAdminDatabaseUrl() });
  await admin.connect();
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      TEST_DB_NAME,
    ]);
    if (exists.rowCount === 0) {
      // Database names cannot be bound parameters; TEST_DB_NAME is a constant, not user input.
      await admin.query(`CREATE DATABASE ${TEST_DB_NAME}`);
    }
  } finally {
    await admin.end();
  }

  execSync('npx prisma migrate deploy', {
    cwd: path.join(ROOT_DIR, 'packages/database'),
    env: { ...process.env, DATABASE_URL: getTestDatabaseUrl() },
    stdio: 'pipe',
  });

  await emptyTestBucket();
}

/**
 * Tests upload real files into a TEST-ONLY bucket. Resetting the database does not remove them, so
 * they would pile up over time. Empty that bucket before each run. The bucket name is a constant
 * here (never taken from settings), so this can never touch the real "worksync-files" bucket.
 */
const TEST_BUCKET = 'worksync-test-files';
async function emptyTestBucket(): Promise<void> {
  const { S3_ENDPOINT, S3_ACCESS_KEY, S3_SECRET_KEY, S3_REGION } = process.env;
  if (!S3_ENDPOINT || !S3_ACCESS_KEY || !S3_SECRET_KEY) return;
  const s3 = new S3Client({
    endpoint: S3_ENDPOINT,
    region: S3_REGION ?? 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY },
  });
  try {
    let token: string | undefined;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({ Bucket: TEST_BUCKET, ContinuationToken: token }),
      );
      const keys = (page.Contents ?? []).map((o) => ({ Key: o.Key! }));
      if (keys.length) {
        await s3.send(
          new DeleteObjectsCommand({ Bucket: TEST_BUCKET, Delete: { Objects: keys, Quiet: true } }),
        );
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  } catch {
    // The bucket may not exist yet on the very first run; the API creates it when it starts.
  }
}
