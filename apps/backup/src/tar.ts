/**
 * A small tar writer and reader for the file-storage part of a backup.
 *
 * The archive is standard POSIX tar (ustar + PAX extended headers), so after decrypting it can be
 * listed or unpacked with any `tar`. Each stored object becomes one entry: a PAX header carrying the
 * object's real key (`path`, any length, any characters) and its content type
 * (`WORKSYNC.contentType`), then a regular-file entry named `objects/<n>`. Only this reader ever
 * turns a key back into a storage key; keys are never used as file-system paths.
 *
 * A key with a non-ASCII character is written with `hdrcharset=BINARY` ahead of its `path`. The path
 * bytes are still UTF-8 and this reader always decodes them as UTF-8; the record only tells other tools
 * not to translate them. Without it, bsdtar (tar.exe on Windows 3.8.9) converts the path to the
 * process's ANSI code page when it lists the archive, cannot represent e.g. Cyrillic or a check mark
 * there, and rejects the entry ("Archive entry has empty or unreadable filename ... skipping", exit 1).
 * Keys that are pure ASCII are written exactly as before, byte for byte.
 */
import { Readable } from 'node:stream';
import { IntegrityError } from './errors';

const BLOCK = 512;
const MAX_ENTRY_BYTES = 8 * 1024 ** 3 - 1; // the largest size an 11-digit octal field holds

export interface TarEntry {
  /** The storage key. */
  key: string;
  size: number;
  contentType?: string;
  body: AsyncIterable<Buffer | Uint8Array>;
}

export interface TarFile {
  key: string;
  size: number;
  contentType?: string;
  /** Must be read to its end (or left unread: the reader skips what remains). */
  body: Readable;
}

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

function header(name: string, size: number, mtime: number, type: '0' | 'x'): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, 'utf8');
  block.write(octal(0o644, 8), 100, 'ascii');
  block.write(octal(0, 8), 108, 'ascii');
  block.write(octal(0, 8), 116, 'ascii');
  block.write(octal(size, 12), 124, 'ascii');
  block.write(octal(mtime, 12), 136, 'ascii');
  block.write('        ', 148, 'ascii'); // the checksum is computed with this field as spaces
  block.write(type, 156, 'ascii');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return block;
}

/** True when every character is ASCII (one byte each in UTF-8). */
function isAscii(text: string): boolean {
  return Buffer.byteLength(text, 'utf8') === text.length;
}

function padding(size: number): Buffer {
  return Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
}

function paxRecord(key: string, value: string): Buffer {
  const rest = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let length = rest.length + 1;
  while (String(length).length + rest.length !== length)
    length = String(length).length + rest.length;
  return Buffer.concat([Buffer.from(String(length), 'ascii'), rest]);
}

/** Streams the entries as tar bytes. Fails if a body is not exactly `size` bytes long. */
export async function* tarStream(
  entries: AsyncIterable<TarEntry>,
  mtimeSeconds: number,
): AsyncGenerator<Buffer> {
  let index = 0;
  for await (const entry of entries) {
    if (!Number.isInteger(entry.size) || entry.size < 0 || entry.size > MAX_ENTRY_BYTES) {
      throw new RangeError(`object "${entry.key}" has a size that cannot be archived`);
    }
    // POSIX.1-2008 pax: `hdrcharset=BINARY` means "do not translate the path". It must come first.
    const records = !isAscii(entry.key)
      ? [paxRecord('hdrcharset', 'BINARY'), paxRecord('path', entry.key)]
      : [paxRecord('path', entry.key)];
    if (entry.contentType) records.push(paxRecord('WORKSYNC.contentType', entry.contentType));
    const pax = Buffer.concat(records);
    yield header(`PaxHeader/${index}`, pax.length, mtimeSeconds, 'x');
    yield pax;
    yield padding(pax.length);
    yield header(`objects/${index}`, entry.size, mtimeSeconds, '0');
    let written = 0;
    for await (const chunk of entry.body) {
      written += chunk.length;
      if (written > entry.size)
        throw new Error(`object "${entry.key}" is larger than it announced`);
      yield Buffer.from(chunk);
    }
    if (written !== entry.size) {
      throw new Error(`object "${entry.key}" ended after ${written} of ${entry.size} bytes`);
    }
    yield padding(entry.size);
    index += 1;
  }
  yield Buffer.alloc(BLOCK * 2);
}

/** Reads exact byte counts from an async source. */
class ByteReader {
  private readonly iterator: AsyncIterator<Buffer | Uint8Array>;
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;

  constructor(source: AsyncIterable<Buffer | Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    if (this.ended) return false;
    const next = await this.iterator.next();
    if (next.done) {
      this.ended = true;
      return false;
    }
    const chunk = Buffer.from(next.value);
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    return true;
  }

  /** Up to `count` bytes (fewer only at the end of the input). */
  async take(count: number): Promise<Buffer> {
    while (this.buffer.length < count && (await this.fill())) {
      /* keep reading */
    }
    const part = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(part.length);
    return part;
  }

  /** At least one byte and at most `max`, or an empty buffer at the end. */
  async takeSome(max: number): Promise<Buffer> {
    if (this.buffer.length === 0) await this.fill();
    return this.take(Math.min(max, this.buffer.length));
  }

  /** Reads everything that is left, so that the source can finish (and report its own errors). */
  async drain(): Promise<void> {
    this.buffer = Buffer.alloc(0);
    while (await this.fill()) this.buffer = Buffer.alloc(0);
  }
}

function parsePax(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = Number(data.subarray(offset, space).toString('ascii'));
    if (space < 0 || !Number.isInteger(length) || length < 1 || offset + length > data.length) {
      throw new IntegrityError('archive is damaged (extended header)');
    }
    const text = data.subarray(space + 1, offset + length - 1).toString('utf8');
    const equals = text.indexOf('=');
    if (equals > 0) records.set(text.slice(0, equals), text.slice(equals + 1));
    offset += length;
  }
  return records;
}

function readHeader(block: Buffer): { name: string; size: number; type: string } | null {
  if (block.every((byte) => byte === 0)) return null;
  const stored = parseInt(block.subarray(148, 154).toString('ascii'), 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  if (stored !== sum) throw new IntegrityError('archive is damaged (header checksum)');
  const size = parseInt(block.subarray(124, 135).toString('ascii'), 8);
  if (!Number.isInteger(size) || size < 0) throw new IntegrityError('archive is damaged (size)');
  const nul = block.indexOf(0, 0);
  return {
    name: block.subarray(0, nul < 0 || nul > 100 ? 100 : nul).toString('utf8'),
    size,
    type: String.fromCharCode(block[156]!),
  };
}

/** Reads a tar produced by `tarStream`, calling `onFile` for each entry in order. Returns the totals. */
export async function readTar(
  source: AsyncIterable<Buffer | Uint8Array>,
  onFile: (file: TarFile) => Promise<void>,
): Promise<{ files: number; bytes: number }> {
  const reader = new ByteReader(source);
  let pax = new Map<string, string>();
  let files = 0;
  let bytes = 0;
  let sawEnd = false;
  for (;;) {
    const block = await reader.take(BLOCK);
    if (block.length === 0) break;
    if (block.length < BLOCK) throw new IntegrityError('archive is truncated (partial header)');
    const info = readHeader(block);
    if (info === null) {
      sawEnd = true;
      break;
    }
    if (info.type === 'x') {
      const data = await reader.take(info.size);
      if (data.length < info.size)
        throw new IntegrityError('archive is truncated (extended header)');
      await reader.take(padding(info.size).length);
      pax = parsePax(data);
      continue;
    }
    if (info.type !== '0' && info.type !== '\0') {
      throw new IntegrityError(`archive contains an unexpected entry type "${info.type}"`);
    }
    const key = pax.get('path') ?? info.name;
    const contentType = pax.get('WORKSYNC.contentType');
    pax = new Map();
    let remaining = info.size;
    let truncated = false;
    const body = Readable.from(
      (async function* () {
        while (remaining > 0) {
          const part = await reader.takeSome(Math.min(remaining, 64 * 1024));
          if (part.length === 0) {
            truncated = true;
            throw new IntegrityError(`archive is truncated inside "${key}"`);
          }
          remaining -= part.length;
          yield part;
        }
      })(),
    );
    await onFile({ key, size: info.size, ...(contentType ? { contentType } : {}), body });
    // Skip what the callback did not read.
    while (remaining > 0 && !truncated) {
      const part = await reader.takeSome(Math.min(remaining, 64 * 1024));
      if (part.length === 0) throw new IntegrityError(`archive is truncated inside "${key}"`);
      remaining -= part.length;
    }
    await reader.take(padding(info.size).length);
    files += 1;
    bytes += info.size;
  }
  if (!sawEnd) throw new IntegrityError('archive is truncated (no end marker)');
  await reader.drain();
  return { files, bytes };
}
