import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { readTar, tarStream, type TarEntry } from './tar';
import { IntegrityError } from './errors';

async function collect(source: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function* entries(
  list: { key: string; data: Buffer; contentType?: string }[],
): AsyncGenerator<TarEntry> {
  for (const item of list) {
    yield {
      key: item.key,
      size: item.data.length,
      ...(item.contentType ? { contentType: item.contentType } : {}),
      body: Readable.from([item.data.subarray(0, 100), item.data.subarray(100)]),
    };
  }
}

async function readAll(tar: Buffer) {
  const found: { key: string; data: Buffer; contentType?: string }[] = [];
  const totals = await readTar(Readable.from([tar]), async (file) => {
    const chunks: Buffer[] = [];
    for await (const chunk of file.body) chunks.push(Buffer.from(chunk));
    found.push({
      key: file.key,
      data: Buffer.concat(chunks),
      ...(file.contentType ? { contentType: file.contentType } : {}),
    });
  });
  return { found, totals };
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
  { key: 'big', data: randomBytes(70_000) },
];

describe('tar', () => {
  it('round-trips keys of any length, content types, empty and large files', async () => {
    const tar = await collect(tarStream(entries(items), 1_700_000_000));
    expect(tar.length % 512).toBe(0);
    const { found, totals } = await readAll(tar);
    expect(found).toEqual(items);
    expect(totals).toEqual({ files: 4, bytes: items.reduce((n, i) => n + i.data.length, 0) });
  });

  it('an empty archive is valid', async () => {
    const { found, totals } = await readAll(await collect(tarStream(entries([]), 0)));
    expect(found).toEqual([]);
    expect(totals).toEqual({ files: 0, bytes: 0 });
  });

  it('is a standard tar (busybox/GNU tar can list it)', async () => {
    const tar = await collect(tarStream(entries(items), 1_700_000_000));
    const { spawnSync } = await import('node:child_process');
    const result = spawnSync('tar', ['tf', '-'], { input: tar });
    expect(result.status).toBe(0);
    expect(result.stdout.toString().trim().split('\n')).toHaveLength(4);
  });

  it('refuses a body that does not match its announced size', async () => {
    const short: TarEntry = { key: 'k', size: 10, body: Readable.from([Buffer.alloc(5)]) };
    const long: TarEntry = { key: 'k', size: 3, body: Readable.from([Buffer.alloc(5)]) };
    await expect(
      collect(
        tarStream(
          (async function* () {
            yield short;
          })(),
          0,
        ),
      ),
    ).rejects.toThrow(/ended after 5 of 10/);
    await expect(
      collect(
        tarStream(
          (async function* () {
            yield long;
          })(),
          0,
        ),
      ),
    ).rejects.toThrow(/larger than it announced/);
  });

  it('detects truncation and a damaged header', async () => {
    const tar = await collect(tarStream(entries(items), 0));
    await expect(readAll(tar.subarray(0, tar.length - 1024))).rejects.toThrow(IntegrityError); // no end marker
    await expect(readAll(tar.subarray(0, 2000))).rejects.toThrow(IntegrityError); // inside a file
    const bad = Buffer.from(tar);
    bad[10] = bad[10]! ^ 1;
    await expect(readAll(bad)).rejects.toThrow(IntegrityError);
  });
});
