import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { readTar, tarStream, type TarEntry } from './tar';

/**
 * Validates the archive byte by byte, with no external `tar` (so it gives the same answer on Linux,
 * macOS and Windows, whatever tar.exe or locale is installed). It follows POSIX.1-2001 (pax) and
 * ustar: block structure, header checksums, octal fields, the pax record syntax with its own length
 * prefix, content padding and the two zero blocks that end the archive. It does not use `readTar`.
 */
const BLOCK = 512;

async function collect(source: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function field(block: Buffer, start: number, length: number): string {
  const raw = block.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? raw.length : end).toString('latin1');
}

interface Parsed {
  type: string;
  name: string;
  size: number;
  mtime: number;
  data: Buffer;
}

function parseHeader(block: Buffer): Omit<Parsed, 'data'> {
  const stored = parseInt(field(block, 148, 8).trim(), 8);
  const copy = Buffer.from(block);
  copy.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of copy) sum += byte;
  if (sum !== stored) throw new Error(`bad header checksum: ${sum} != ${stored}`);
  if (field(block, 257, 6) !== 'ustar') throw new Error('missing ustar magic');
  if (block.subarray(263, 265).toString('ascii') !== '00') throw new Error('bad ustar version');
  for (const [start, length] of [
    [100, 8],
    [108, 8],
    [116, 8],
    [124, 12],
    [136, 12],
  ] as const) {
    if (!/^[0-7]+$/.test(field(block, start, length)))
      throw new Error(`bad octal field at ${start}`);
    if (block[start + length - 1] !== 0)
      throw new Error(`octal field at ${start} is not NUL-ended`);
  }
  return {
    type: String.fromCharCode(block[156]!),
    name: field(block, 0, 100),
    size: parseInt(field(block, 124, 12), 8),
    mtime: parseInt(field(block, 136, 12), 8),
  };
}

/** The records of a pax extended header, each `"<length> <key>=<value>\n"` with the length counting itself. */
function parsePaxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = Number(data.subarray(offset, space).toString('ascii'));
    if (space < 0 || !Number.isInteger(length) || offset + length > data.length) {
      throw new Error('bad pax record length');
    }
    const record = data.subarray(offset, offset + length);
    if (record[record.length - 1] !== 0x0a)
      throw new Error('pax record does not end with a newline');
    const body = record.subarray(space - offset + 1, record.length - 1).toString('utf8');
    const equals = body.indexOf('=');
    if (equals < 1) throw new Error('pax record without a key');
    records.set(body.slice(0, equals), body.slice(equals + 1));
    offset += length;
  }
  return records;
}

function parseArchive(tar: Buffer) {
  if (tar.length % BLOCK !== 0) throw new Error('size is not a whole number of blocks');
  const files: {
    key: string;
    name: string;
    data: Buffer;
    pax: Map<string, string>;
    mtime: number;
  }[] = [];
  let offset = 0;
  let pending: Map<string, string> | undefined;
  for (;;) {
    const block = tar.subarray(offset, offset + BLOCK);
    if (block.length < BLOCK) throw new Error('archive ends without its two zero blocks');
    if (block.every((byte) => byte === 0)) {
      if (!tar.subarray(offset + BLOCK, offset + 2 * BLOCK).every((byte) => byte === 0)) {
        throw new Error('only one zero block at the end');
      }
      if (offset + 2 * BLOCK !== tar.length) throw new Error('data after the end marker');
      if (pending) throw new Error('a pax header was not followed by a file');
      return files;
    }
    const header = parseHeader(block);
    const start = offset + BLOCK;
    const data = tar.subarray(start, start + header.size);
    if (data.length !== header.size) throw new Error('entry data is cut short');
    const padded = Math.ceil(header.size / BLOCK) * BLOCK;
    if (!tar.subarray(start + header.size, start + padded).every((byte) => byte === 0)) {
      throw new Error('entry padding is not zero');
    }
    offset = start + padded;
    if (header.type === 'x') {
      if (pending) throw new Error('two pax headers in a row');
      pending = parsePaxRecords(data);
    } else if (header.type === '0') {
      const pax = pending ?? new Map<string, string>();
      pending = undefined;
      files.push({
        key: pax.get('path') ?? header.name,
        name: header.name,
        data,
        pax,
        mtime: header.mtime,
      });
    } else {
      throw new Error(`unexpected entry type ${header.type}`);
    }
  }
}

async function* entries(
  list: { key: string; data: Buffer; contentType?: string }[],
): AsyncGenerator<TarEntry> {
  for (const item of list) {
    yield {
      key: item.key,
      size: item.data.length,
      ...(item.contentType ? { contentType: item.contentType } : {}),
      body: Readable.from([item.data]),
    };
  }
}

const longKey = `org/${'a'.repeat(36)}/task/${'b'.repeat(36)}/${'c'.repeat(150)}`;
const items = [
  { key: 'org/1/task/2/abc', data: randomBytes(1000), contentType: 'image/png' },
  { key: longKey, data: randomBytes(512) },
  {
    key: 'unicode/файл ✓ with spaces.txt',
    data: Buffer.alloc(0),
    contentType: 'text/plain; charset=utf-8',
  },
  { key: 'emoji/😀/日本語.txt', data: randomBytes(3), contentType: 'text/plain' },
  { key: 'big', data: randomBytes(70_000) },
];

describe('tar format, validated without any external tar (identical on every platform)', () => {
  it('is well-formed ustar + pax, entry by entry, with the real keys in the pax path', async () => {
    const tar = await collect(tarStream(entries(items), 1_700_000_000));
    const files = parseArchive(tar);
    expect(files).toHaveLength(items.length);
    files.forEach((file, index) => {
      const original = items[index]!;
      expect(file.key).toBe(original.key);
      expect(file.data.equals(original.data)).toBe(true);
      expect(file.pax.get('WORKSYNC.contentType')).toBe(original.contentType);
      expect(file.name).toBe(`objects/${index}`); // a short, ASCII-only on-disk name; keys are never paths
      expect(file.mtime).toBe(1_700_000_000);
    });
  });

  it('puts every non-ASCII or long name only in the pax path, never in a ustar name field', async () => {
    const tar = await collect(tarStream(entries(items), 1_700_000_000));
    for (const file of parseArchive(tar)) expect(file.name).toMatch(/^objects\/\d+$/);
    const nonAscii = items.filter((item) => /[^\x20-\x7e]/.test(item.key));
    expect(nonAscii.length).toBeGreaterThanOrEqual(2);
  });

  it('declares hdrcharset=BINARY, first, for a non-ASCII key only, so no tool translates the UTF-8 path', async () => {
    const tar = await collect(tarStream(entries(items), 1_700_000_000));
    const files = parseArchive(tar);
    for (const file of files) {
      const keys = [...file.pax.keys()];
      if (Buffer.byteLength(file.key, 'utf8') !== file.key.length) {
        expect(keys.slice(0, 2)).toEqual(['hdrcharset', 'path']);
        expect(file.pax.get('hdrcharset')).toBe('BINARY');
      } else {
        expect(keys).not.toContain('hdrcharset');
      }
    }
    const unicode = files.find((file) => file.key === 'unicode/файл ✓ with spaces.txt');
    expect(unicode).toBeDefined();
    expect(unicode!.pax.get('path')).toBe('unicode/файл ✓ with spaces.txt'); // not escaped, not shortened
  });

  describe('compatibility with archives written before hdrcharset was added', () => {
    // Written by the previous writer: "org/1/a" (text/plain) and "unicode/файл ✓ with spaces.txt".
    const LEGACY = gunzipSync(
      Buffer.from(
        'H4sIAAAAAAACA+3VMU7DMBiGYc89hU9QfyZ2MnViQUKCCiohRte1aKoqiZK/wmXuDVg5BCviEuEKnAQBEkMZkColSM3/LJa8ePGnd+riWXCLUCuIrgBAaszXCWD/BNJEaGNPTJbBfN5rwGgho+jBpiFXC0AMk05l5Wg5Kes7pZUbJVbeXF6dX99enI59WVAoaLatwoRCJFWtXV6MBDse5XwVPDWqy///5/6xt39kVidCgvffOTf3PIIBm/70X//f/q393f+E+98HY7/7vylyXy6Cetu1z+1L+yrfnx7lfU5L2VTOh2ZMkbj8x9t/3eEbB/XfcP/7ELcPPALGGBugDwzuHtYAFAAA',
        'base64',
      ),
    );

    it('the fixture is the old format (no hdrcharset anywhere) and still validates', () => {
      expect(LEGACY.length).toBe(5120);
      expect(LEGACY.includes('hdrcharset')).toBe(false);
      expect(parseArchive(LEGACY).map((file) => file.key)).toEqual([
        'org/1/a',
        'unicode/файл ✓ with spaces.txt',
      ]);
    });

    it('the current reader reads it unchanged', async () => {
      const found: { key: string; data: string; contentType?: string }[] = [];
      await readTar(Readable.from([LEGACY]), async (file) => {
        const chunks: Buffer[] = [];
        for await (const chunk of file.body) chunks.push(Buffer.from(chunk));
        found.push({
          key: file.key,
          data: Buffer.concat(chunks).toString(),
          ...(file.contentType ? { contentType: file.contentType } : {}),
        });
      });
      expect(found).toEqual([
        { key: 'org/1/a', data: 'abc', contentType: 'text/plain' },
        { key: 'unicode/файл ✓ with spaces.txt', data: 'xyz' },
      ]);
    });

    it('an ASCII-only entry is byte for byte what the old writer produced', async () => {
      const now = await collect(
        tarStream(
          entries([{ key: 'org/1/a', data: Buffer.from('abc'), contentType: 'text/plain' }]),
          1_700_000_000,
        ),
      );
      expect(now.subarray(0, 4 * BLOCK).equals(LEGACY.subarray(0, 4 * BLOCK))).toBe(true);
    });
  });

  it('an empty archive is exactly two zero blocks', async () => {
    const tar = await collect(tarStream(entries([]), 0));
    expect(tar.length).toBe(2 * BLOCK);
    expect(parseArchive(tar)).toEqual([]);
  });

  it('the validator itself rejects a damaged archive (so it cannot pass vacuously)', async () => {
    const tar = await collect(tarStream(entries(items), 1_700_000_000));
    const badChecksum = Buffer.from(tar);
    badChecksum[0] = badChecksum[0]! ^ 0xff;
    expect(() => parseArchive(badChecksum)).toThrow(/checksum/);
    expect(() => parseArchive(tar.subarray(0, tar.length - BLOCK))).toThrow();
    expect(() => parseArchive(tar.subarray(0, tar.length - 7))).toThrow(/whole number of blocks/);
  });
});
