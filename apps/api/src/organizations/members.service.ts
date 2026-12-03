import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  assignableRoles,
  canManageMember,
  type ChangeMemberRoleInput,
  type MemberDto,
} from '@worksync/shared';
import { AuditService } from '../common/audit/audit.service';
import type { OrgContext } from '../common/authenticated-request';
import { ChannelsService } from '../chat/channels.service';
import { ChatEvents } from '../chat/chat-events';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';

@Injectable()
export class MembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly channels: ChannelsService,
    private readonly chatEvents: ChatEvents,
  ) {}

  async list(organizationId: string): Promise<MemberDto[]> {
    const members = await this.prisma.organizationMember.findMany({
      where: { organizationId },
      include: { user: { select: { name: true, email: true, avatarUrl: true } } },
      orderBy: { joinedAt: 'asc' },
    });
    return members.map((m) => ({
      userId: m.userId,
      name: m.user.name,
      email: m.user.email,
      avatarUrl: m.user.avatarUrl,
      role: m.role,
      joinedAt: m.joinedAt.toISOString(),
    }));
  }

  private async findTarget(ctx: OrgContext, targetUserId: string) {
    const target = await this.prisma.organizationMember.findUnique({
      where: {
        organizationId_userId: { organizationId: ctx.organizationId, userId: targetUserId },
      },
    });
    if (!target) throw new NotFoundException('Member not found');
    return target;
  }

  async changeRole(
    ctx: OrgContext,
    targetUserId: string,
    input: ChangeMemberRoleInput,
    ip?: string,
  ): Promise<MemberDto> {
    if (targetUserId === ctx.userId)
      throw new BadRequestException('You cannot change your own role');
    const target = await this.findTarget(ctx, targetUserId);

    // You may only change people ranked below you, and only to roles below your own.
    if (!canManageMember(ctx.role, target.role)) {
      throw new ForbiddenException('You cannot change this member’s role');
    }
    if (!assignableRoles(ctx.role).includes(input.role)) {
      throw new ForbiddenException('You cannot assign that role');
    }

    // The role condition makes this fail safely if the role changed a moment ago.
    const updated = await this.prisma.organizationMember.updateMany({
      where: { id: target.id, role: target.role },
      data: { role: input.role },
    });
    if (updated.count !== 1)
      throw new ConflictException('The member was changed by someone else. Reload and try again.');

    await this.audit.record({
      action: 'member.role_changed',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'user',
      targetId: targetUserId,
      ip,
      metadata: { from: target.role, to: input.role },
    });
    return (await this.list(ctx.organizationId)).find((m) => m.userId === targetUserId)!;
  }

  async remove(ctx: OrgContext, targetUserId: string, ip?: string): Promise<void> {
    if (targetUserId === ctx.userId) {
      throw new BadRequestException('Use "Leave organization" to remove yourself');
    }
    const target = await this.findTarget(ctx, targetUserId);
    if (!canManageMember(ctx.role, target.role)) {
      throw new ForbiddenException('You cannot remove this member');
    }
    await this.prisma.organizationMember.delete({ where: { id: target.id } });
    // Out of every channel and conversation of this organization, in the database and live.
    // Shares of restricted documents end with membership, so a later re-invitation does not bring them back.
    await this.prisma.documentPermission.deleteMany({
      where: { userId: targetUserId, document: { organizationId: ctx.organizationId } },
    });
    const left = await this.channels.removeUserFromOrganization(ctx.organizationId, targetUserId);
    await this.realtime.evictUser(ctx.organizationId, targetUserId); // stop live updates at once
    await this.chatEvents.leftOrganization(ctx.organizationId, targetUserId, left);
    await this.audit.record({
      action: 'member.removed',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'user',
      targetId: targetUserId,
      ip,
      metadata: { role: target.role },
    });
  }
}
