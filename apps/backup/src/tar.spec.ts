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
    const { spawnSync } = await import('node:child_process');
    const list = (archive: Buffer) => {
      const result = spawnSync('tar', ['tf', '-'], { input: archive });
      const stdout = result.stdout?.toString() ?? '';
      return {
        status: result.status,
        signal: result.signal,
        spawnError: result.error?.message,
        stdout,
        lines: stdout.trim().split(/\r?\n/),
        stderr: result.stderr?.toString() ?? '',
      };
    };
    const tar = await collect(tarStream(entries(items), 1_700_000_000));
    const full = list(tar);
    // A failure must say what the tool did, not only that it failed: the exit status, the signal, any
    // spawn error, the tool's own words on stderr and stdout (JSON, so line endings and odd bytes show),
    // its version, and what it does with each entry on its own (which entry it objects to).
    // No failure is excused: every entry must list, with a status of 0, on every platform.
    const explain = async (what: string, run: typeof full): Promise<never> => {
      const version = spawnSync('tar', ['--version']);
      const perEntry: Record<string, unknown>[] = [];
      for (const item of items) {
        const one = list(await collect(tarStream(entries([item]), 1_700_000_000)));
        perEntry.push({
          key: item.key.length > 60 ? `${item.key.slice(0, 60)}...` : item.key,
          status: one.status,
          stderr: one.stderr,
          stdout: one.stdout,
        });
      }
      throw new Error(
        `${what}\n` +
          JSON.stringify(
            {
              status: run.status,
              signal: run.signal,
              spawnError: run.spawnError,
              stderr: run.stderr,
              stdout: run.stdout,
              toolVersion: version.stdout?.toString().split(/\r?\n/)[0] ?? version.error?.message,
              platform: process.platform,
              locale: {
                LC_ALL: process.env.LC_ALL ?? '(unset)',
                LANG: process.env.LANG ?? '(unset)',
              },
              perEntry,
            },
            null,
            2,
          ),
      );
    };
    if (full.status !== 0 || full.lines.length !== 4) {
      await explain('tar did not list the archive: expected status 0 and 4 entries', full);
    }
    expect(full.status).toBe(0);
    expect(full.lines).toHaveLength(4);
  });

  it('lists the exact entry "unicode/файл ✓ with spaces.txt" on its own (bsdtar 3.8.9 on Windows rejected it)', async () => {
    const { spawnSync } = await import('node:child_process');
    const key = 'unicode/файл ✓ with spaces.txt';
    const tar = await collect(
      tarStream(
        entries([{ key, data: Buffer.from('x'), contentType: 'text/plain; charset=utf-8' }]),
        1_700_000_000,
      ),
    );
    const result = spawnSync('tar', ['tf', '-'], { input: tar });
    const stderr = result.stderr?.toString() ?? '';
    const stdout = result.stdout?.toString() ?? '';
    if (result.status !== 0 || /unreadable filename/i.test(stderr)) {
      throw new Error(
        `tar rejected the entry ${JSON.stringify(key)}: ${JSON.stringify({ status: result.status, stderr, stdout }, null, 2)}`,
      );
    }
    expect(result.status).toBe(0);
    expect(stdout.trim().split(/\r?\n/)).toHaveLength(1);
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
