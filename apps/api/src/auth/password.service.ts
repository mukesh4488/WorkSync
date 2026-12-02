import { Injectable, OnModuleInit } from '@nestjs/common';
import * as argon2 from 'argon2';

/**
 * Password hashing with Argon2id (the current OWASP recommendation).
 * Parameters follow OWASP's minimum: 19 MiB memory, 2 iterations, 1 thread.
 * Each hash contains its own random salt.
 */
@Injectable()
export class PasswordService implements OnModuleInit {
  private readonly options = {
    type: argon2.argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  } as const;

  /** Hash of a throw-away password, used to keep login time equal for unknown emails. */
  private dummyHash = '';

  async onModuleInit(): Promise<void> {
    this.dummyHash = await this.hash('not-a-real-password-for-timing-only');
  }

  hash(password: string): Promise<string> {
    return argon2.hash(password, this.options);
  }

  /** Returns false (never throws) when the hash is malformed or does not match. */
  async verify(hash: string, password: string): Promise<boolean> {
    try {
      return await argon2.verify(hash, password);
    } catch {
      return false;
    }
  }

  /**
   * Called when the email does not exist, so the response takes about as long as
   * a real password check. This stops attackers discovering which emails are registered.
   */
  async verifyDummy(password: string): Promise<void> {
    await this.verify(this.dummyHash, password);
  }
}
