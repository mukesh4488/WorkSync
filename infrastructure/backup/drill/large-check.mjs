// Drill check of the large-file path, against the real offsite storage: a stream of random bytes (LARGE_MIB, default
// 200) is encrypted, uploaded as a multipart upload (8 MiB parts), downloaded, decrypted and compared
// with the original by SHA-256, while the process memory is observed. It uses the backup tool's own compiled
// modules, so it tests exactly what a backup uses. It writes one object under drill-large/ in the offsite
// bucket (no deletion is possible with the tool; the drill removes the throw-away offsite container).
//
//   node /app/drill/large-check.mjs        (mounted into the container by restore-drill.sh)

/* global console, process, setInterval, clearInterval */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const require = createRequire('/app/');
const { createS3Client, S3ObjectStore } = require('/app/apps/backup/dist/objectStore.js');
const {
  DecryptStream,
  DigestTap,
  EncryptStream,
  parseMasterKey,
} = require('/app/apps/backup/dist/crypto.js');

const settings = {
  endpoint: process.env.BACKUP_S3_ENDPOINT,
  region: 'us-east-1',
  bucket: process.env.BACKUP_S3_BUCKET,
  accessKeyId: process.env.BACKUP_S3_ACCESS_KEY,
  secretAccessKey: process.env.BACKUP_S3_SECRET_KEY,
  forcePathStyle: true,
};
const store = new S3ObjectStore(createS3Client(settings), settings.bucket, settings.endpoint);
const master = parseMasterKey(process.env.BACKUP_ENCRYPTION_KEY);
const TOTAL = Number(process.env.LARGE_MIB ?? 200) * 1024 * 1024;
const key = `drill-large/${Date.now()}.bin`;
let peakRss = 0;
const sample = setInterval(() => (peakRss = Math.max(peakRss, process.memoryUsage().rss)), 50);

const plainTap = new DigestTap();
const cipherTap = new DigestTap();
const source = Readable.from(
  (async function* () {
    for (let sent = 0; sent < TOTAL; sent += 1024 * 1024) yield randomBytes(1024 * 1024);
  })(),
);
const started = Date.now();
await Promise.all([
  pipeline(source, plainTap, new EncryptStream(master, 'drill|large'), cipherTap),
  store.put(key, cipherTap),
]);
const uploadMs = Date.now() - started;
const head = await store.head(key);

const back = await store.get(key);
const checkTap = new DigestTap();
const t1 = Date.now();
await pipeline(back.body, new DecryptStream(master, 'drill|large'), checkTap, async (s) => {
  for await (const chunk of s) void chunk;
});
const downloadMs = Date.now() - t1;
clearInterval(sample);
const ok =
  head.size === cipherTap.bytes &&
  checkTap.bytes === TOTAL &&
  checkTap.digest() === plainTap.digest();
console.log(
  JSON.stringify(
    {
      ok,
      plaintextMiB: TOTAL / 1048576,
      encryptedBytes: cipherTap.bytes,
      storedBytes: head.size,
      sha256Match: checkTap.digest() === plainTap.digest(),
      uploadSeconds: uploadMs / 1000,
      downloadDecryptSeconds: downloadMs / 1000,
      peakRssMiB: Math.round(peakRss / 1048576),
      note: 'compare peakRssMiB with plaintextMiB: the stream is never held in memory',
    },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 1);
