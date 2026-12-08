import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  DecryptStream,
  DigestTap,
  EncryptStream,
  keyFingerprint,
  manifestMac,
  parseMasterKey,
} from './crypto';
import { ConfigError, IntegrityError } from './errors';

const master = randomBytes(32);

async function collect(source: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function encrypt(plain: Buffer, context = 'b|f', chunkSize = 1024, key = master): Promise<Buffer> {
  return collect(Readable.from([plain]).pipe(new EncryptStream(key, context, chunkSize)));
}

async function decrypt(data: Buffer, context = 'b|f', key = master): Promise<Buffer> {
  const out: Buffer[] = [];
  await pipeline(
    Readable.from([data]),
    new DecryptStream(key, context),
    async (source: AsyncIterable<Buffer>) => {
      for await (const chunk of source) out.push(chunk);
    },
  );
  return Buffer.concat(out);
}

describe('master key', () => {
  it('accepts 32 random bytes in base64', () => {
    expect(parseMasterKey(randomBytes(32).toString('base64'))).toHaveLength(32);
  });
  it.each([
    ['', /not set/],
    ['CHANGE_ME_base64', /example value/],
    ['not base64!!', /base64/],
    [randomBytes(16).toString('base64'), /at least 32 bytes/],
    [Buffer.alloc(40, 1).toString('base64'), /random/],
  ])('rejects %j', (value, message) => {
    expect(() => parseMasterKey(value)).toThrow(ConfigError);
    expect(() => parseMasterKey(value)).toThrow(message);
  });
  it('never shows the value in its error', () => {
    const secret = Buffer.alloc(40, 1).toString('base64');
    try {
      parseMasterKey(secret);
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });
});

describe('chunked encryption', () => {
  it.each([0, 1, 1023, 1024, 1025, 5000, 3 * 1024])('round-trips %d bytes', async (size) => {
    const plain = randomBytes(size);
    const sealed = await encrypt(plain);
    expect(sealed.includes(plain.subarray(0, 32)) && size >= 32).toBe(false);
    expect((await decrypt(sealed)).equals(plain)).toBe(true);
  });

  it('gives different output every time (fresh salt and nonce)', async () => {
    const plain = randomBytes(100);
    expect((await encrypt(plain)).equals(await encrypt(plain))).toBe(false);
  });

  it('refuses the wrong key', async () => {
    const sealed = await encrypt(randomBytes(3000));
    await expect(decrypt(sealed, 'b|f', randomBytes(32))).rejects.toThrow(IntegrityError);
  });

  it('refuses a file moved to another backup or name (context is bound)', async () => {
    const sealed = await encrypt(randomBytes(3000), 'backup1|database.dump.enc');
    await expect(decrypt(sealed, 'backup2|database.dump.enc')).rejects.toThrow(IntegrityError);
  });

  it('detects a changed byte in every part of the file', async () => {
    const sealed = await encrypt(randomBytes(3000));
    for (const offset of [0, 6, 20, 45, 50, 1100, sealed.length - 1]) {
      const bad = Buffer.from(sealed);
      bad[offset] = bad[offset]! ^ 0x01;
      await expect(decrypt(bad)).rejects.toThrow(IntegrityError);
    }
  });

  it('detects truncation at any frame boundary and inside frames', async () => {
    const sealed = await encrypt(randomBytes(5000)); // 5 frames of 1024 + a last one
    const frame = 4 + 1024 + 16;
    for (const cut of [10, 45, 45 + frame, 45 + 2 * frame, sealed.length - 1, sealed.length - 20]) {
      await expect(decrypt(sealed.subarray(0, cut))).rejects.toThrow(IntegrityError);
    }
  });

  it('detects trailing data, dropped, repeated and swapped frames', async () => {
    const sealed = await encrypt(randomBytes(5000));
    const frame = 4 + 1024 + 16;
    const header = sealed.subarray(0, 45);
    const frames = [0, 1, 2, 3, 4].map((i) =>
      sealed.subarray(45 + i * frame, 45 + (i + 1) * frame),
    );
    const last = sealed.subarray(45 + 5 * frame);
    await expect(decrypt(Buffer.concat([sealed, Buffer.from([0])]))).rejects.toThrow(
      IntegrityError,
    );
    await expect(
      decrypt(Buffer.concat([header, frames[0]!, frames[2]!, ...frames.slice(3), last])),
    ).rejects.toThrow(IntegrityError);
    await expect(
      decrypt(Buffer.concat([header, frames[0]!, frames[0]!, ...frames.slice(1), last])),
    ).rejects.toThrow(IntegrityError);
    await expect(
      decrypt(Buffer.concat([header, frames[1]!, frames[0]!, ...frames.slice(2), last])),
    ).rejects.toThrow(IntegrityError);
  });

  it('rejects something that is not a backup file', async () => {
    await expect(
      decrypt(Buffer.from('hello, this is not a backup file at all, no.')),
    ).rejects.toThrow(IntegrityError);
    await expect(decrypt(Buffer.alloc(0))).rejects.toThrow(IntegrityError);
  });

  it('works when the input arrives in tiny pieces', async () => {
    const plain = randomBytes(4000);
    const sealed = await encrypt(plain);
    const pieces = Array.from({ length: Math.ceil(sealed.length / 7) }, (_, i) =>
      sealed.subarray(i * 7, i * 7 + 7),
    );
    const out: Buffer[] = [];
    await pipeline(
      Readable.from(pieces),
      new DecryptStream(master, 'b|f'),
      async (s: AsyncIterable<Buffer>) => {
        for await (const c of s) out.push(c);
      },
    );
    expect(Buffer.concat(out).equals(plain)).toBe(true);
  });
});

describe('digests and manifest signature', () => {
  it('DigestTap counts and hashes without changing the data', async () => {
    const tap = new DigestTap();
    const out = await collect(Readable.from([Buffer.from('abc')]).pipe(tap));
    expect(out.toString()).toBe('abc');
    expect(tap.bytes).toBe(3);
    expect(tap.digest()).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('the signature depends on both the key and the content; the fingerprint on the key', () => {
    const other = randomBytes(32);
    expect(manifestMac(master, '{}')).not.toBe(manifestMac(other, '{}'));
    expect(manifestMac(master, '{}')).not.toBe(manifestMac(master, '{ }'));
    expect(keyFingerprint(master)).not.toBe(keyFingerprint(other));
    expect(keyFingerprint(master)).toBe(keyFingerprint(master));
  });
});
