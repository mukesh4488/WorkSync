/**
 * Encryption and checksums for backup files.
 *
 * Format ("WSBK" v1), chosen so that a large file can be encrypted and decrypted as a stream, every
 * piece is authenticated, and a file cut short or reordered is detected:
 *
 *   header (45 bytes)  "WSBK" 0x01 | chunk size (u32, big endian) | salt (32 random bytes) | nonce prefix (4 random bytes)
 *   frame, repeated    plaintext length (u32, big endian) | ciphertext (same length) | GCM tag (16 bytes)
 *
 * - Cipher: AES-256-GCM. The data key is HKDF-SHA-256(master key, salt, "worksync-backup-v1|data|<context>"):
 *   a new key for every file, bound to the backup id and file name (<context>), so a file cannot be
 *   passed off as another backup's file.
 * - Nonce of frame n: nonce prefix (4 bytes) | n (u64, big endian). Never repeats within a file.
 * - Additional authenticated data of a frame: the whole header | n | 1 if this is the last frame else 0.
 *   Cutting the file, dropping, repeating or swapping frames makes a tag fail.
 * - Every file ends with exactly one "last" frame (it may be empty).
 *
 * The master key is 32 or more random bytes given as base64 (`openssl rand -base64 32`). A passphrase
 * is not accepted: no key stretching is done, so a weak secret would be weak.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import { ConfigError, IntegrityError } from './errors';

const MAGIC = Buffer.from([0x57, 0x53, 0x42, 0x4b, 0x01]); // "WSBK" + version 1
const HEADER_LENGTH = MAGIC.length + 4 + 32 + 4;
const TAG_LENGTH = 16;
export const DEFAULT_CHUNK_SIZE = 1024 * 1024;
const MAX_CHUNK_SIZE = 16 * 1024 * 1024;
export const ENCRYPTION_NAME = 'aes-256-gcm-chunked-v1';

/** Reads the master key. Throws a ConfigError (never showing the value) when it is not usable. */
export function parseMasterKey(text: string | undefined): Buffer {
  const value = (text ?? '').trim();
  if (value === '') throw new ConfigError('BACKUP_ENCRYPTION_KEY is not set');
  if (/change_me/i.test(value)) {
    throw new ConfigError('BACKUP_ENCRYPTION_KEY is still the example value');
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    throw new ConfigError('BACKUP_ENCRYPTION_KEY must be base64 (openssl rand -base64 32)');
  }
  const key = Buffer.from(value, 'base64');
  if (key.length < 32) {
    throw new ConfigError(
      'BACKUP_ENCRYPTION_KEY must decode to at least 32 bytes (openssl rand -base64 32)',
    );
  }
  if (new Set(key).size < 8) {
    throw new ConfigError('BACKUP_ENCRYPTION_KEY does not look random');
  }
  return key;
}

function derive(master: Buffer, salt: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', master, salt, info, 32));
}

/** Short public label of a key, stored in the manifest to tell "wrong key" from "damaged data". */
export function keyFingerprint(master: Buffer): string {
  return derive(master, Buffer.alloc(32), 'worksync-backup-v1|fingerprint')
    .subarray(0, 6)
    .toString('hex');
}

/** HMAC-SHA-256 that authenticates a manifest. */
export function manifestMac(master: Buffer, canonicalJson: string): string {
  const key = derive(master, Buffer.alloc(32), 'worksync-backup-v1|manifest-mac');
  return createHmac('sha256', key).update(canonicalJson).digest('hex');
}

export function macEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

function frameAad(header: Buffer, counter: bigint, last: boolean): Buffer {
  const tail = Buffer.alloc(9);
  tail.writeBigUInt64BE(counter, 0);
  tail[8] = last ? 1 : 0;
  return Buffer.concat([header, tail]);
}

function frameNonce(prefix: Buffer, counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce, 0);
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

/** Encrypts everything written to it. `context` binds the file to its backup and name. */
export class EncryptStream extends Transform {
  private readonly header: Buffer;
  private readonly key: Buffer;
  private readonly noncePrefix: Buffer;
  private readonly chunkSize: number;
  private pending: Buffer = Buffer.alloc(0);
  private counter = 0n;
  private headerSent = false;

  constructor(master: Buffer, context: string, chunkSize: number = DEFAULT_CHUNK_SIZE) {
    super();
    if (chunkSize < 1 || chunkSize > MAX_CHUNK_SIZE) throw new RangeError('invalid chunk size');
    this.chunkSize = chunkSize;
    const salt = randomBytes(32);
    this.noncePrefix = randomBytes(4);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(chunkSize);
    this.header = Buffer.concat([MAGIC, size, salt, this.noncePrefix]);
    this.key = derive(master, salt, `worksync-backup-v1|data|${context}`);
  }

  private seal(plain: Buffer, last: boolean): Buffer {
    const counter = this.counter++;
    const cipher = createCipheriv('aes-256-gcm', this.key, frameNonce(this.noncePrefix, counter));
    cipher.setAAD(frameAad(this.header, counter, last));
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(plain.length);
    return Buffer.concat([length, body, cipher.getAuthTag()]);
  }

  private sendHeader(): void {
    if (!this.headerSent) {
      this.headerSent = true;
      this.push(this.header);
    }
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    try {
      this.sendHeader();
      this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
      // Always keep at least one byte back: the last frame must be flagged as the last one.
      while (this.pending.length > this.chunkSize) {
        this.push(this.seal(this.pending.subarray(0, this.chunkSize), false));
        this.pending = this.pending.subarray(this.chunkSize);
      }
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _flush(callback: TransformCallback): void {
    try {
      this.sendHeader();
      this.push(this.seal(this.pending, true));
      this.pending = Buffer.alloc(0);
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }
}

/** Decrypts and authenticates a stream made by EncryptStream. Any damage ends it with an IntegrityError. */
export class DecryptStream extends Transform {
  private buffer: Buffer = Buffer.alloc(0);
  private header?: Buffer;
  private key?: Buffer;
  private noncePrefix?: Buffer;
  private chunkSize = 0;
  private counter = 0n;
  private readonly master: Buffer;
  private readonly context: string;

  constructor(master: Buffer, context: string) {
    super();
    this.master = master;
    this.context = context;
  }

  private open(frame: Buffer, last: boolean): Buffer {
    const length = frame.readUInt32BE(0);
    const counter = this.counter++;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.key!,
      frameNonce(this.noncePrefix!, counter),
    );
    decipher.setAAD(frameAad(this.header!, counter, last));
    decipher.setAuthTag(frame.subarray(4 + length, 4 + length + TAG_LENGTH));
    try {
      return Buffer.concat([decipher.update(frame.subarray(4, 4 + length)), decipher.final()]);
    } catch {
      throw new IntegrityError(
        `backup data failed authentication in frame ${counter} (damaged, forged, or made with another key)`,
      );
    }
  }

  private parseHeader(): boolean {
    if (this.header) return true;
    if (this.buffer.length < HEADER_LENGTH) return false;
    const header = this.buffer.subarray(0, HEADER_LENGTH);
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new IntegrityError('not a WorkSync backup file (wrong header)');
    }
    this.chunkSize = header.readUInt32BE(MAGIC.length);
    if (this.chunkSize < 1 || this.chunkSize > MAX_CHUNK_SIZE) {
      throw new IntegrityError('backup file header is damaged (chunk size)');
    }
    this.header = Buffer.from(header);
    const salt = header.subarray(MAGIC.length + 4, MAGIC.length + 36);
    this.noncePrefix = Buffer.from(header.subarray(MAGIC.length + 36, HEADER_LENGTH));
    this.key = derive(this.master, salt, `worksync-backup-v1|data|${this.context}`);
    this.buffer = this.buffer.subarray(HEADER_LENGTH);
    return true;
  }

  private frameSize(): number | null {
    if (this.buffer.length < 4) return null;
    const length = this.buffer.readUInt32BE(0);
    if (length > this.chunkSize) throw new IntegrityError('backup file is damaged (frame size)');
    return 4 + length + TAG_LENGTH;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    try {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      if (!this.parseHeader()) return callback();
      for (;;) {
        const size = this.frameSize();
        // A frame is final only if nothing follows it, which is known at the end of the input.
        if (size === null || this.buffer.length <= size) break;
        const frame = this.buffer.subarray(0, size);
        this.buffer = this.buffer.subarray(size);
        this.push(this.open(frame, false));
      }
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _flush(callback: TransformCallback): void {
    try {
      if (!this.parseHeader()) throw new IntegrityError('backup file is truncated (no header)');
      const size = this.frameSize();
      if (size === null || this.buffer.length !== size) {
        throw new IntegrityError(
          'backup file is truncated or has trailing data (no valid last frame)',
        );
      }
      this.push(this.open(this.buffer, true));
      this.buffer = Buffer.alloc(0);
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }
}

/** Passes data through unchanged while counting bytes and computing SHA-256. */
export class DigestTap extends Transform {
  private readonly hash = createHash('sha256');
  bytes = 0;

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.hash.update(chunk);
    this.bytes += chunk.length;
    callback(null, chunk);
  }

  /** Call once the stream has ended. */
  digest(): string {
    return this.hash.copy().digest('hex');
  }
}
