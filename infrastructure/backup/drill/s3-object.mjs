// Drill helper: reads or writes ONE object of the offsite backup destination, so the drill can damage a
// backup on purpose (and put the original back). Binary data goes through standard input/output.
//
//   node /app/drill/s3-object.mjs get <key> > file       (mounted into the container by restore-drill.sh)
//   node /app/drill/s3-object.mjs put <key> < file
//
// Uses BACKUP_S3_* from the container. Not part of the product; never shipped in an image.

/* global process, Buffer */
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

const [operation, key] = process.argv.slice(2);
const s3 = new S3Client({
  endpoint: process.env.BACKUP_S3_ENDPOINT,
  region: process.env.BACKUP_S3_REGION || 'us-east-1',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.BACKUP_S3_ACCESS_KEY,
    secretAccessKey: process.env.BACKUP_S3_SECRET_KEY,
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
const Bucket = process.env.BACKUP_S3_BUCKET;
if (operation === 'get') {
  const object = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
  for await (const chunk of object.Body) process.stdout.write(chunk);
} else if (operation === 'put') {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  await s3.send(new PutObjectCommand({ Bucket, Key: key, Body: Buffer.concat(chunks) }));
} else {
  process.stderr.write('usage: get <key> | put <key>\n');
  process.exit(2);
}
