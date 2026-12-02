import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import type {
  ChangePasswordInput,
  DeactivateAccountInput,
  PublicUser,
  UpdateProfileInput,
} from '@worksync/shared';
import { PasswordService } from '../auth/password.service';
import { TokenService } from '../auth/token.service';
import { toPublicUser } from '../auth/user.mapper';
import { AuditService } from '../common/audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
  ) {}

  async updateProfile(userId: string, input: UpdateProfileInput): Promise<PublicUser> {
    const user = await this.prisma.user.update({ where: { id: userId }, data: input });
    return toPublicUser(user);
  }

  /** Verifies the current password, saves the new one, and logs out every other device. */
  async changePassword(userId: string, input: ChangePasswordInput, ip?: string): Promise<void> {
    await this.requirePassword(userId, input.currentPassword);
    const passwordHash = await this.passwords.hash(input.newPassword);
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash } });
    await this.tokens.revokeAllForUser(userId);
    await this.audit.record({ action: 'auth.password_changed', actorId: userId, ip });
  }

  /** Deactivates (does not delete) the account and ends all sessions. */
  async deactivate(userId: string, input: DeactivateAccountInput, ip?: string): Promise<void> {
    await this.requirePassword(userId, input.password);

    // An organization must never be left owned by an account that cannot sign in.
    const owned = await this.prisma.organization.count({ where: { ownerId: userId } });
    if (owned > 0) {
      throw new ConflictException(
        'You still own an organization. Transfer ownership or delete it before deactivating your account.',
      );
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: { isActive: false, deactivatedAt: new Date() },
    });
    await this.tokens.revokeAllForUser(userId);
    await this.audit.record({ action: 'auth.account_deactivated', actorId: userId, ip });
  }

  private async requirePassword(userId: string, password: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true },
    });
    if (!(await this.passwords.verify(user.passwordHash, password))) {
      throw new UnauthorizedException('Current password is incorrect');
    }
  }
}
