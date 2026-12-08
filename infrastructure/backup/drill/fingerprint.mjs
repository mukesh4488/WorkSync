// Prints a fingerprint of the database and the file storage of the stack it runs in, as JSON:
// for every table its row count and an MD5 of all its rows, for every stored object its size,
// content type and SHA-256, and the applied migrations. Two stacks with equal fingerprints hold the
// same data. Run it INSIDE the stack's backup container (it has psql and the S3 client):
//
//   docker compose ... run --rm --no-deps -T --entrypoint node backup --input-type=module - < fingerprint.mjs
//
// It reads DATABASE_URL and S3_* from the container (the stack's own database and bucket) and only reads.

/* global console, process, URL */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';

const url = new URL(process.env.DATABASE_URL);
const env = {
  PATH: process.env.PATH,
  PGHOST: url.hostname,
  PGPORT: url.port || '5432',
  PGUSER: decodeURIComponent(url.username),
  PGPASSWORD: decodeURIComponent(url.password),
  PGDATABASE: url.pathname.slice(1),
};
const psql = (sql) =>
  execFileSync('psql', ['-X', '-A', '-t', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
    env,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  }).trim();

const tables = psql("select tablename from pg_tables where schemaname = 'public' order by 1")
  .split('\n')
  .filter(Boolean);
const result = { tables: {}, migrations: [], objects: {} };
for (const table of tables) {
  const [rows, md5] = psql(
    `select count(*), md5(coalesce(string_agg(x::text, E'\\n' order by x::text), '')) from "${table}" x`,
  ).split('|');
  result.tables[table] = { rows: Number(rows), md5 };
}
result.migrations = psql(
  'select migration_name from _prisma_migrations where finished_at is not null order by 1',
)
  .split('\n')
  .filter(Boolean);

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION || 'us-east-1',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY,
    secretAccessKey: process.env.S3_SECRET_KEY,
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
const bucket = process.env.S3_BUCKET;
const keys = [];
let token;
do {
  const page = await s3.send(
    new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }),
  );
  for (const item of page.Contents ?? []) keys.push(item.Key);
  token = page.IsTruncated ? page.NextContinuationToken : undefined;
} while (token);
for (const key of keys.sort()) {
  const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of object.Body) {
    hash.update(chunk);
    size += chunk.length;
  }
  result.objects[key] = {
    size,
    contentType: object.ContentType ?? null,
    sha256: hash.digest('hex'),
  };
}
console.log(JSON.stringify(result, null, 2));
