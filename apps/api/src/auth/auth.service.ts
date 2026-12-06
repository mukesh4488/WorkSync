import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@worksync/database';
import type { LoginInput, PublicUser, RegisterInput } from '@worksync/shared';
import { AuditService } from '../common/audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { PasswordService } from './password.service';
import { SessionMeta, TokenService } from './token.service';
import { toPublicUser } from './user.mapper';

export interface AuthSession {
  user: PublicUser;
  accessToken: string;
  refreshToken: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
  ) {}

  async register(input: RegisterInput, meta: SessionMeta): Promise<AuthSession> {
    const passwordHash = await this.passwords.hash(input.password);
    try {
      const user = await this.prisma.user.create({
        data: { email: input.email, name: input.name, passwordHash },
      });
      await this.audit.record({ action: 'auth.registered', actorId: user.id, ip: meta.ip });
      return this.startSession(user, meta);
    } catch (error) {
      // P2002 = unique constraint violated: the email is already registered.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('An account with this email already exists');
      }
      throw error;
    }
  }

  async login(input: LoginInput, meta: SessionMeta): Promise<AuthSession> {
    const user = await this.prisma.user.findUnique({ where: { email: input.email } });

    // Same error and similar timing for "no such user", "wrong password" and "deactivated",
    // so attackers cannot learn which emails exist.
    if (!user) {
      await this.passwords.verifyDummy(input.password);
      await this.audit.record({
        action: 'auth.login_failed',
        ip: meta.ip,
        metadata: { reason: 'unknown_email' },
      });
      throw new UnauthorizedException('Invalid email or password');
    }
    const passwordOk = await this.passwords.verify(user.passwordHash, input.password);
    if (!passwordOk || !user.isActive) {
      await this.audit.record({
        action: 'auth.login_failed',
        actorId: user.id,
        ip: meta.ip,
        metadata: { reason: passwordOk ? 'inactive' : 'bad_password' },
      });
      throw new UnauthorizedException('Invalid email or password');
    }

    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await this.audit.record({ action: 'auth.login', actorId: user.id, ip: meta.ip });
    return this.startSession(user, meta);
  }

  /** Creates a new login session (access token + refresh token) for a user. */
  async startSession(
    user: Parameters<typeof toPublicUser>[0],
    meta: SessionMeta,
  ): Promise<AuthSession> {
    const [accessToken, refresh] = await Promise.all([
      this.tokens.signAccessToken(user.id),
      this.tokens.issueRefreshToken(user.id, meta),
    ]);
    return { user: toPublicUser(user), accessToken, refreshToken: refresh.raw };
  }

  /** Swaps a refresh token for a fresh pair. */
  async refresh(
    rawRefreshToken: string,
    meta: SessionMeta,
    recoveryKey?: string,
  ): Promise<AuthSession> {
    const { userId, raw } = await this.tokens.rotate(rawRefreshToken, meta, recoveryKey);
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.isActive) {
      await this.tokens.revokeAllForUser(userId);
      throw new UnauthorizedException('Invalid session');
    }
    const accessToken = await this.tokens.signAccessToken(user.id);
    return { user: toPublicUser(user), accessToken, refreshToken: raw };
  }

  async logout(rawRefreshToken: string | undefined): Promise<void> {
    if (rawRefreshToken) await this.tokens.revokeByRawToken(rawRefreshToken);
  }
}
