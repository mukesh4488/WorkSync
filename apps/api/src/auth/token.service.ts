import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Prisma } from '@worksync/database';
import type { Env } from '../config/env';
import { AuditService } from '../common/audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';

export interface SessionMeta {
  ip?: string;
  userAgent?: string;
}

/**
 * A recovery key is 16 or more random bytes, base64url, made by the browser for ONE refresh and
 * kept until an answer arrives. Anything else is ignored (strict behaviour, no recovery).
 */
export const RECOVERY_KEY_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

/** Prefix of the text hashed into a family's advisory-lock key (ADR-035, point 9). */
const FAMILY_LOCK_PREFIX = 'refresh-family:';

/** What a rotation decided inside its transaction; acted on after the transaction has committed. */
type RotateOutcome =
  | { kind: 'rotated'; userId: string; raw: string }
  | { kind: 'recovered'; userId: string; familyId: string; raw: string }
  | { kind: 'reuse'; userId: string; familyId: string }
  | { kind: 'rejected'; message: string };

export interface IssuedRefreshToken {
  raw: string; // sent to the browser in a cookie; never stored
  familyId: string;
}

/**
 * Access token: a short-lived (15 min) signed JWT that proves who you are.
 * Refresh token: a long-lived random string that can only be used once, to get
 * a new pair. We store only its SHA-256 hash, so a database leak cannot be
 * used to impersonate anyone. Every use "rotates" it (old one revoked, new one
 * issued). If an already-used token shows up again it was probably stolen, so
 * the whole chain ("family") is revoked.
 *
 * Idempotent recovery (ADR-035, point 9): when the browser sends a one-time recovery key, the next
 * token is not random but HMAC(server secret, hash of the old token + key). If the answer to a
 * refresh is lost, a retry with the SAME old token and the SAME key reproduces the identical token,
 * found by its stored hash and accepted only while it is unused. Every other replay (no key, a wrong
 * key, or the new token already used) is theft, as before. No grace window, no second live token.
 *
 * One lock per family (ADR-035, point 9): every change to a family's tokens (rotation, recovery,
 * revocation by reuse, logout, logout-everywhere) happens inside a transaction that first takes
 * pg_advisory_xact_lock on that family, and reads the token row again AFTER taking it. Requests on
 * one family therefore run one at a time, each seeing the committed result of the one before, so a
 * revocation can never miss a token that a concurrent rotation was creating.
 * Lock order (no deadlocks): a transaction holds at most ONE family lock, except "logout
 * everywhere", which takes all of a user's family locks in ascending key order and nothing else
 * first; no transaction waits for a row lock or a connection while holding a lock it could be
 * blocked on by a request that is waiting for something this one holds.
 */
@Injectable()
export class TokenService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  signAccessToken(userId: string): Promise<string> {
    const minutes = this.config.get('ACCESS_TOKEN_TTL_MINUTES', { infer: true });
    return this.jwt.signAsync({}, { subject: userId, expiresIn: minutes * 60, algorithm: 'HS256' });
  }

  async verifyAccessToken(token: string): Promise<string> {
    const payload = await this.jwt.verifyAsync<{ sub?: string }>(token, { algorithms: ['HS256'] });
    if (!payload.sub) throw new UnauthorizedException();
    return payload.sub;
  }

  static hashToken(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  private expiryDate(): Date {
    const days = this.config.get('REFRESH_TOKEN_TTL_DAYS', { infer: true });
    return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  }

  /** Creates a brand-new refresh token (a new login starts a new family). */
  async issueRefreshToken(
    userId: string,
    meta: SessionMeta,
    familyId: string = randomUUID(),
  ): Promise<IssuedRefreshToken> {
    const raw = randomBytes(32).toString('base64url');
    await this.prisma.refreshToken.create({
      data: {
        userId,
        familyId,
        tokenHash: TokenService.hashToken(raw),
        expiresAt: this.expiryDate(),
        userAgent: meta.userAgent?.slice(0, 255) ?? null,
        ip: meta.ip ?? null,
      },
    });
    return { raw, familyId };
  }

  /** The next token for (old token, recovery key); null when recovery is switched off. */
  private deriveSuccessor(oldTokenHash: string, recoveryKey: string): string | null {
    const secret = this.config.get('REFRESH_RECOVERY_SECRET', { infer: true });
    if (!secret) return null;
    return createHmac('sha256', secret)
      .update(`worksync:refresh-successor:v1\0${oldTokenHash}\0${recoveryKey}`)
      .digest('base64url');
  }

  /**
   * Takes the lock of one token family until the surrounding transaction ends. The key is a 64-bit
   * hash of the family id, so two families can at worst share a lock (harmless extra waiting).
   */
  private async lockFamily(tx: Prisma.TransactionClient, familyId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${FAMILY_LOCK_PREFIX}${familyId}`}, 0))`;
  }

  /** Revokes every unused token of a family. The caller must hold the family lock. */
  private async revokeFamilyLocked(tx: Prisma.TransactionClient, familyId: string): Promise<void> {
    await tx.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /**
   * An already-used token came back WITH a recovery key. The answer is the token that this exact
   * (old token, key) pair would have produced, but only if it exists in the same family and user
   * and is still unused and unexpired; otherwise null (the caller treats it as theft). The caller
   * must hold the family lock, so "unused" cannot change while this runs.
   */
  private async findRecoverable(
    tx: Prisma.TransactionClient,
    existing: { userId: string; familyId: string; tokenHash: string },
    recoveryKey: string,
  ): Promise<string | null> {
    const raw = this.deriveSuccessor(existing.tokenHash, recoveryKey);
    if (!raw) return null;
    const successor = await tx.refreshToken.findUnique({
      where: { tokenHash: TokenService.hashToken(raw) },
    });
    const usable =
      successor &&
      successor.familyId === existing.familyId &&
      successor.userId === existing.userId &&
      successor.revokedAt === null &&
      successor.expiresAt > new Date();
    return usable ? raw : null;
  }

  /**
   * Exchanges a valid refresh token for a new one. Returns the user id it belonged to.
   * `recoveryKey` (optional) makes the exchange repeatable for the same old token and key.
   *
   * The whole decision is made inside one transaction under the family lock, so concurrent requests
   * on one family are strictly ordered. For two requests with the same old token the second one
   * always finds it already used: with the same key it recovers the same new token, with any other
   * key (or none) it is a replay and the whole family is revoked, whichever request came first.
   */
  async rotate(
    rawToken: string,
    meta: SessionMeta,
    recoveryKey?: string,
  ): Promise<{ userId: string; raw: string; recovered?: boolean }> {
    const key = recoveryKey && RECOVERY_KEY_PATTERN.test(recoveryKey) ? recoveryKey : undefined;
    const tokenHash = TokenService.hashToken(rawToken);
    // Only to learn which family to lock: a token never changes family.
    const known = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      select: { familyId: true },
    });
    if (!known) throw new UnauthorizedException('Invalid session');

    const outcome = await this.prisma.$transaction(async (tx): Promise<RotateOutcome> => {
      await this.lockFamily(tx, known.familyId);
      // Read AFTER the lock: this is the committed state left by every earlier request.
      const existing = await tx.refreshToken.findUnique({ where: { tokenHash } });
      if (!existing) return { kind: 'rejected', message: 'Invalid session' };

      if (existing.revokedAt) {
        const recovered = key ? await this.findRecoverable(tx, existing, key) : null;
        if (recovered) {
          return {
            kind: 'recovered',
            userId: existing.userId,
            familyId: existing.familyId,
            raw: recovered,
          };
        }
        // An old token was replayed: assume theft and kill the whole chain. This is committed
        // (not thrown), so the revocation is kept; the caller answers 401 afterwards.
        await this.revokeFamilyLocked(tx, existing.familyId);
        return { kind: 'reuse', userId: existing.userId, familyId: existing.familyId };
      }
      if (existing.expiresAt <= new Date()) return { kind: 'rejected', message: 'Session expired' };

      const raw =
        (key ? this.deriveSuccessor(existing.tokenHash, key) : null) ??
        randomBytes(32).toString('base64url');
      const claimed = await tx.refreshToken.updateMany({
        where: { id: existing.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      // Under the family lock nobody else can have used this token since it was read.
      if (claimed.count !== 1) throw new Error('Refresh token changed while its family was locked');
      await tx.refreshToken.create({
        data: {
          userId: existing.userId,
          familyId: existing.familyId,
          tokenHash: TokenService.hashToken(raw),
          expiresAt: this.expiryDate(),
          userAgent: meta.userAgent?.slice(0, 255) ?? null,
          ip: meta.ip ?? null,
        },
      });
      return { kind: 'rotated', userId: existing.userId, raw };
    });

    switch (outcome.kind) {
      case 'rotated':
        return { userId: outcome.userId, raw: outcome.raw };
      case 'recovered':
        await this.audit.record({
          action: 'auth.refresh_recovered',
          actorId: outcome.userId,
          ip: meta.ip,
          metadata: { familyId: outcome.familyId },
        });
        return { userId: outcome.userId, raw: outcome.raw, recovered: true };
      case 'reuse':
        await this.audit.record({
          action: 'auth.refresh_token_reuse_detected',
          actorId: outcome.userId,
          ip: meta.ip,
          metadata: { familyId: outcome.familyId },
        });
        throw new UnauthorizedException('Invalid session');
      default:
        throw new UnauthorizedException(outcome.message);
    }
  }

  /** Revokes a whole family. Waits for any request that is changing that family, then revokes. */
  async revokeFamily(familyId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.lockFamily(tx, familyId);
      await this.revokeFamilyLocked(tx, familyId);
    });
  }

  /** Logout of one device: revoke the chain that this token belongs to. */
  async revokeByRawToken(rawToken: string): Promise<void> {
    const token = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: TokenService.hashToken(rawToken) },
      select: { familyId: true },
    });
    if (token) await this.revokeFamily(token.familyId);
  }

  /**
   * Takes the lock of every family of this user that still has an unrevoked token, in ascending
   * lock-key order (the one fixed order, so two of these can never wait on each other). A family
   * whose tokens are all revoked can never gain a usable token again, so it needs no lock.
   */
  private async lockUserFamilies(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    const keys = await tx.$queryRaw<{ k: bigint }[]>`
      SELECT DISTINCT hashtextextended(${FAMILY_LOCK_PREFIX} || "familyId"::text, 0) AS k
      FROM refresh_tokens
      WHERE "userId" = ${userId}::uuid AND "revokedAt" IS NULL
      ORDER BY k`;
    for (const { k } of keys) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${k})`;
    }
  }

  /**
   * Logout everywhere (used after password change or account deactivation). Takes the lock of every
   * family that still has an unused token, in ascending lock-key order (so two of these can never
   * wait on each other), then revokes. A rotation in flight in one of those families either
   * finished first (its new token is revoked here) or runs afterwards and finds its token revoked.
   * A brand-new login that starts at the same moment is a new family and is not part of this.
   */
  async revokeAllForUser(userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.lockUserFamilies(tx, userId);
      await tx.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
    await this.realtime.disconnectUser(userId); // also close their live connections
  }
}
