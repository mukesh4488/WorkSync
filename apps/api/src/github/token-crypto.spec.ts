import { randomBytes } from 'node:crypto';
import { TokenCrypto } from './token-crypto';
import { validateEnv } from '../config/env';

const key = () => randomBytes(32).toString('base64');

describe('TokenCrypto', () => {
  const crypto = new TokenCrypto(key());
  const ctx = 'github-token:org-1';

  it('gives back what was stored', () => {
    expect(crypto.decrypt(crypto.encrypt('gho_secret-token', ctx), ctx)).toBe('gho_secret-token');
    expect(crypto.decrypt(crypto.encrypt('', ctx), ctx)).toBe('');
    expect(crypto.decrypt(crypto.encrypt('ünïcödé 🔐', ctx), ctx)).toBe('ünïcödé 🔐');
  });

  it('never contains the secret in what is stored, and has a version prefix', () => {
    const stored = crypto.encrypt('gho_secret-token', ctx);
    expect(stored).not.toContain('gho_secret-token');
    expect(stored.startsWith('v1.')).toBe(true);
    expect(stored.split('.')).toHaveLength(4);
  });

  it('uses a fresh IV every time: the same secret never encrypts the same way twice', () => {
    const many = new Set(
      Array.from({ length: 200 }, () => crypto.encrypt('same', ctx).split('.')[1]),
    );
    expect(many.size).toBe(200);
    expect(crypto.encrypt('same', ctx)).not.toBe(crypto.encrypt('same', ctx));
  });

  it('detects any change to the stored text', () => {
    const [v, iv, tag, data] = crypto.encrypt('gho_secret-token', ctx).split('.');
    const flip = (b64: string) => {
      const buf = Buffer.from(b64, 'base64url');
      buf[0] = buf[0]! ^ 1;
      return buf.toString('base64url');
    };
    for (const bad of [
      [v, flip(iv!), tag, data],
      [v, iv, flip(tag!), data],
      [v, iv, tag, flip(data!)],
    ]) {
      expect(() => crypto.decrypt(bad.join('.'), ctx)).toThrow('could not be decrypted');
    }
  });

  it('refuses a ciphertext moved to another place (different context)', () => {
    const stored = crypto.encrypt('gho_secret-token', 'github-token:org-1');
    expect(() => crypto.decrypt(stored, 'github-token:org-2')).toThrow();
    expect(() => crypto.decrypt(stored, 'github-webhook:org-1')).toThrow();
  });

  it('refuses another key and unknown formats, without echoing the secret', () => {
    const stored = crypto.encrypt('gho_secret-token', ctx);
    expect(() => new TokenCrypto(key()).decrypt(stored, ctx)).toThrow();
    for (const bad of ['', 'garbage', 'v2.a.b.c', 'v1.a.b', `${stored}.extra`]) {
      expect(() => crypto.decrypt(bad, ctx)).toThrow();
    }
    try {
      new TokenCrypto(key()).decrypt(stored, ctx);
    } catch (e) {
      expect(String(e)).not.toContain('gho_secret-token');
    }
  });

  it('only accepts a 32-byte key', () => {
    expect(() => new TokenCrypto('')).toThrow();
    expect(() => new TokenCrypto(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
    expect(() => new TokenCrypto(randomBytes(64).toString('base64'))).toThrow(/32 bytes/);
  });
});

describe('GitHub settings', () => {
  const base = {
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    JWT_ACCESS_SECRET: 'a-very-long-random-secret-with-over-32-chars',
  };
  const full = {
    ...base,
    GITHUB_CLIENT_ID: 'id',
    GITHUB_CLIENT_SECRET: 'secret',
    GITHUB_TOKEN_ENCRYPTION_KEY: key(),
    API_PUBLIC_URL: 'https://abc.example.com',
  };

  it('are optional as a group', () => {
    const env = validateEnv(base);
    expect(env.GITHUB_CLIENT_ID).toBeUndefined();
    expect(env.GITHUB_API_URL).toBe('https://api.github.com');
    expect(validateEnv(full).API_PUBLIC_URL).toBe('https://abc.example.com');
  });

  it('are all required once one is set', () => {
    expect(() => validateEnv({ ...base, GITHUB_CLIENT_ID: 'id' })).toThrow(/GITHUB_CLIENT_SECRET/);
    const withoutUrl = { ...full } as Record<string, unknown>;
    delete withoutUrl.API_PUBLIC_URL;
    expect(() => validateEnv(withoutUrl)).toThrow(/API_PUBLIC_URL/);
  });

  it('reject a key that is not 32 bytes, and plain http in production', () => {
    expect(() =>
      validateEnv({ ...full, GITHUB_TOKEN_ENCRYPTION_KEY: randomBytes(8).toString('base64') }),
    ).toThrow(/32 random bytes/);
    expect(() =>
      validateEnv({
        ...full,
        NODE_ENV: 'production',
        API_PUBLIC_URL: 'http://abc.example.com',
        JWT_ACCESS_SECRET: 'x'.repeat(40),
      }),
    ).toThrow(/https/);
  });
});
