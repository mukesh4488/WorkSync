/**
 * The manifest describes one backup and is written LAST: a backup without a manifest is incomplete
 * and is never used. It is plain JSON (it holds counts, sizes, names and digests, no tenant data)
 * and carries an HMAC made with the encryption key, so nobody who can write to the offsite storage
 * can forge or edit one without the key.
 */
import { keyFingerprint, macEquals, manifestMac } from './crypto';
import { IntegrityError } from './errors';

export const MANIFEST_FORMAT = 1;

export interface ArtifactInfo {
  /** File name inside the backup folder. */
  name: string;
  role: 'database' | 'files';
  /** Encrypted file as stored offsite. */
  bytes: number;
  sha256: string;
  /** What it held before encryption (a PostgreSQL custom-format dump, or a tar archive). */
  plaintextBytes: number;
  plaintextSha256: string;
  encryption: string;
}

export interface Manifest {
  format: number;
  backupId: string;
  createdAt: string;
  completedAt: string;
  tool: string;
  keyId: string;
  keyFingerprint: string;
  database: { name: string; serverVersion: string; migrations: string[] };
  files: { objectCount: number; totalBytes: number; skippedBecauseDeleted: number };
  artifacts: ArtifactInfo[];
}

export interface SignedManifest extends Manifest {
  mac: string;
}

export const DATABASE_ARTIFACT = 'database.dump.enc';
export const FILES_ARTIFACT = 'files.tar.enc';
export const MANIFEST_NAME = 'manifest.json';

export function backupFolder(prefix: string, backupId: string): string {
  return `${prefix}/backups/${backupId}/`;
}

export function backupIdFrom(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

export function backupIdToDate(id: string): Date | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(id);
  if (!match) return null;
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function signManifest(master: Buffer, manifest: Manifest): SignedManifest {
  return { ...manifest, mac: manifestMac(master, JSON.stringify(manifest)) };
}

/** Parses and authenticates a manifest. Throws IntegrityError (with a hint when the key differs). */
export function openManifest(master: Buffer, text: string): SignedManifest {
  let parsed: SignedManifest;
  try {
    parsed = JSON.parse(text) as SignedManifest;
  } catch {
    throw new IntegrityError('the backup manifest is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.mac !== 'string') {
    throw new IntegrityError('the backup manifest has no signature');
  }
  const { mac, ...body } = parsed;
  if (!macEquals(mac, manifestMac(master, JSON.stringify(body)))) {
    if (body.keyFingerprint && body.keyFingerprint !== keyFingerprint(master)) {
      throw new IntegrityError(
        `this backup was made with a different encryption key (key id "${body.keyId}"); the key in use does not match`,
      );
    }
    throw new IntegrityError('the backup manifest failed authentication (edited or damaged)');
  }
  if (body.format !== MANIFEST_FORMAT) {
    throw new IntegrityError(`unsupported backup format ${String(body.format)}`);
  }
  return parsed;
}

/** What a restore must hold: the encryption "context" binds each file to its backup and name. */
export function artifactContext(backupId: string, name: string): string {
  return `${backupId}|${name}`;
}
