import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 'v1';
const IV_BYTES = 12; // the size AES-GCM is designed for
const KEY_BYTES = 32; // AES-256

/**
 * Encrypts secrets (GitHub tokens, webhook secrets) before they are stored.
 *
 *  - AES-256-GCM: the data is hidden AND any change to it is detected when decrypting.
 *  - A fresh random IV for every encryption, so the same secret never encrypts the same way twice.
 *  - "Associated data": a label such as "github-token:<organization id>" is mixed in, so a
 *    ciphertext copied into another row or another kind of field refuses to decrypt.
 *  - The stored text carries a version ("v1"), so the algorithm or key can change later.
 *
 * Errors never include the secret or the ciphertext.
 */
export class TokenCrypto {
  private readonly key: Buffer;

  constructor(base64Key: string) {
    const key = Buffer.from(base64Key, 'base64');
    if (key.length !== KEY_BYTES) {
      throw new Error('The encryption key must be 32 bytes, base64 encoded');
    }
    this.key = key;
  }

  encrypt(plaintext: string, context: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(context, 'utf8'));
    const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, iv, tag, data]
      .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
      .join('.');
  }

  decrypt(stored: string, context: string): string {
    const [version, iv, tag, data, ...extra] = stored.split('.');
    if (version !== VERSION || !iv || !tag || data === undefined || extra.length > 0) {
      throw new Error('Stored secret has an unknown format');
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
      decipher.setAAD(Buffer.from(context, 'utf8'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([
        decipher.update(Buffer.from(data, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new Error('Stored secret could not be decrypted');
    }
  }
}
