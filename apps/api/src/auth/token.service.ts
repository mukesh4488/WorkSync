import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Env } from '../config/env';
import { AuditService } from '../common/audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';

export interface SessionMeta {
  ip?: string;
  userAgent?: string;
}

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

  /** Exchanges a valid refresh token for a new one. Returns the user id it belonged to. */
  async rotate(rawToken: string, meta: SessionMeta): Promise<{ userId: string; raw: string }> {
    const existing = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: TokenService.hashToken(rawToken) },
    });
    if (!existing) throw new UnauthorizedException('Invalid session');

    if (existing.revokedAt) {
      // An old token was replayed: assume theft and kill the whole chain.
      await this.revokeFamily(existing.familyId);
      await this.audit.record({
        action: 'auth.refresh_token_reuse_detected',
        actorId: existing.userId,
        ip: meta.ip,
        metadata: { familyId: existing.familyId },
      });
      throw new UnauthorizedException('Invalid session');
    }
    if (existing.expiresAt <= new Date()) throw new UnauthorizedException('Session expired');

    const raw = randomBytes(32).toString('base64url');
    await this.prisma.$transaction(async (tx) => {
      // Only one concurrent request can win this update (revokedAt must still be null).
      const claimed = await tx.refreshToken.updateMany({
        where: { id: existing.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (claimed.count !== 1) throw new UnauthorizedException('Invalid session');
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
    });
    return { userId: existing.userId, raw };
  }

  async revokeFamily(familyId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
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

  /** Logout everywhere (used after password change or account deactivation). */
  async revokeAllForUser(userId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.realtime.disconnectUser(userId); // also close their live connections
  }
}
