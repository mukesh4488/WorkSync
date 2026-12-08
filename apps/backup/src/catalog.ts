/** Finding backups in the destination and proving that their files are intact. */
import { pipeline } from 'node:stream/promises';
import { DecryptStream, DigestTap } from './crypto';
import { IntegrityError } from './errors';
import type { Logger } from './log';
import {
  artifactContext,
  backupFolder,
  backupIdToDate,
  MANIFEST_NAME,
  openManifest,
  type ArtifactInfo,
  type SignedManifest,
} from './manifest';
import type { ObjectStore } from './objectStore';

export interface CatalogEntry {
  id: string;
  createdAt: Date;
  /** complete: manifest present and authentic. incomplete: files but no manifest (a failed run). invalid: manifest does not authenticate. */
  state: 'complete' | 'incomplete' | 'invalid';
  manifest?: SignedManifest;
  problem?: string;
}

export async function readAll(stream: AsyncIterable<Buffer | Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** Newest first. */
export async function listBackups(
  store: ObjectStore,
  prefix: string,
  master: Buffer,
): Promise<CatalogEntry[]> {
  const root = `${prefix}/backups/`;
  const names = new Map<string, Set<string>>();
  for await (const object of store.list(root)) {
    const [id, ...rest] = object.key.slice(root.length).split('/');
    if (!id || rest.length === 0) continue;
    (names.get(id) ?? names.set(id, new Set()).get(id)!).add(rest.join('/'));
  }
  const entries: CatalogEntry[] = [];
  for (const [id, files] of names) {
    const createdAt = backupIdToDate(id);
    if (!createdAt) continue;
    if (!files.has(MANIFEST_NAME)) {
      entries.push({
        id,
        createdAt,
        state: 'incomplete',
        problem: 'no manifest (the run did not finish)',
      });
      continue;
    }
    try {
      const object = await store.get(`${backupFolder(prefix, id)}${MANIFEST_NAME}`);
      if (!object) throw new IntegrityError('the manifest disappeared while listing');
      const manifest = openManifest(master, (await readAll(object.body)).toString('utf8'));
      if (manifest.backupId !== id)
        throw new IntegrityError('the manifest belongs to another backup');
      entries.push({ id, createdAt, state: 'complete', manifest });
    } catch (error) {
      if (!(error instanceof IntegrityError)) throw error;
      entries.push({ id, createdAt, state: 'invalid', problem: error.message });
    }
  }
  return entries.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

/**
 * Reads a stored file completely and checks, against the manifest: its size, its SHA-256, that every
 * encrypted piece authenticates (so the right key, nothing cut, nothing changed) and the size and
 * SHA-256 of what is inside. Nothing is stored anywhere; memory use is a few megabytes.
 */
export async function verifyArtifact(
  store: ObjectStore,
  prefix: string,
  backupId: string,
  info: ArtifactInfo,
  master: Buffer,
): Promise<void> {
  const key = `${backupFolder(prefix, backupId)}${info.name}`;
  const object = await store.get(key);
  if (!object) throw new IntegrityError(`${info.name} is missing from the backup`);
  const cipherTap = new DigestTap();
  const plainTap = new DigestTap();
  await pipeline(
    object.body,
    cipherTap,
    new DecryptStream(master, artifactContext(backupId, info.name)),
    plainTap,
    async (source: AsyncIterable<Buffer>) => {
      for await (const chunk of source) void chunk;
    },
  );
  if (cipherTap.bytes !== info.bytes || cipherTap.digest() !== info.sha256) {
    throw new IntegrityError(`${info.name} does not match its recorded size or checksum`);
  }
  if (plainTap.bytes !== info.plaintextBytes || plainTap.digest() !== info.plaintextSha256) {
    throw new IntegrityError(`${info.name} decrypts to something other than what was backed up`);
  }
}

export async function verifyBackup(
  store: ObjectStore,
  prefix: string,
  manifest: SignedManifest,
  master: Buffer,
  log: Logger,
): Promise<void> {
  for (const artifact of manifest.artifacts) {
    const started = Date.now();
    await verifyArtifact(store, prefix, manifest.backupId, artifact, master);
    log.info('verified', {
      backupId: manifest.backupId,
      file: artifact.name,
      encryptedBytes: artifact.bytes,
      ms: Date.now() - started,
    });
  }
}
