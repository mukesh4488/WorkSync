import {
  ConflictException,
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma } from '@worksync/database';
import type {
  CreateOrganizationInput,
  DeleteOrganizationInput,
  OrganizationDetail,
  OrganizationSummary,
  TransferOwnershipInput,
  UpdateOrganizationInput,
} from '@worksync/shared';
import { PasswordConfirmationService } from '../auth/password-confirmation.service';
import { AuditService } from '../common/audit/audit.service';
import type { OrgContext } from '../common/authenticated-request';
import { ChannelsService } from '../chat/channels.service';
import { ChatEvents } from '../chat/chat-events';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { StorageService } from '../storage/storage.service';
import { randomSuffix, slugify } from './slug.util';

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordConfirmationService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly realtime: RealtimeService,
    private readonly channels: ChannelsService,
    private readonly chatEvents: ChatEvents,
  ) {}

  /** Creates an organization, makes the creator its Owner, and adds a default "General" workspace. */
  async create(
    userId: string,
    input: CreateOrganizationInput,
    ip?: string,
  ): Promise<OrganizationSummary> {
    const base = slugify(input.name, 'org');
    for (let attempt = 0; attempt < 5; attempt++) {
      const slug = attempt === 0 ? base : `${base}-${randomSuffix()}`;
      try {
        const org = await this.prisma.$transaction(async (tx) => {
          const created = await tx.organization.create({
            data: { name: input.name, slug, ownerId: userId },
          });
          await tx.organizationMember.create({
            data: { organizationId: created.id, userId, role: 'OWNER' },
          });
          await tx.workspace.create({
            data: { organizationId: created.id, name: 'General', slug: 'general' },
          });
          return created;
        });
        await this.audit.record({
          action: 'org.created',
          actorId: userId,
          organizationId: org.id,
          targetType: 'organization',
          targetId: org.id,
          ip,
        });
        return {
          id: org.id,
          name: org.name,
          slug: org.slug,
          role: 'OWNER',
          createdAt: org.createdAt.toISOString(),
        };
      } catch (error) {
        // P2002: slug already used by another organization. Try again with a random suffix.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
          continue;
        throw error;
      }
    }
    throw new ConflictException(
      'Could not generate a unique organization address. Try a different name.',
    );
  }

  /** Only the organizations the user belongs to. */
  async listMine(userId: string): Promise<OrganizationSummary[]> {
    const memberships = await this.prisma.organizationMember.findMany({
      where: { userId },
      include: { organization: true },
      orderBy: { organization: { name: 'asc' } },
    });
    return memberships.map((m) => ({
      id: m.organization.id,
      name: m.organization.name,
      slug: m.organization.slug,
      role: m.role,
      createdAt: m.organization.createdAt.toISOString(),
    }));
  }

  async getDetail(ctx: OrgContext): Promise<OrganizationDetail> {
    const org = await this.prisma.organization.findUnique({
      where: { id: ctx.organizationId },
      include: { _count: { select: { members: true, workspaces: true } } },
    });
    if (!org) throw new NotFoundException('Organization not found');
    return {
      id: org.id,
      name: org.name,
      slug: org.slug,
      role: ctx.role,
      createdAt: org.createdAt.toISOString(),
      ownerId: org.ownerId,
      memberCount: org._count.members,
      workspaceCount: org._count.workspaces,
    };
  }

  async update(
    ctx: OrgContext,
    input: UpdateOrganizationInput,
    ip?: string,
  ): Promise<OrganizationDetail> {
    await this.prisma.organization.update({
      where: { id: ctx.organizationId },
      data: { name: input.name },
    });
    await this.audit.record({
      action: 'org.updated',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'organization',
      targetId: ctx.organizationId,
      ip,
    });
    return this.getDetail(ctx);
  }

  /**
   * Permanent deletion, protected three ways: only the Owner (checked by the route),
   * the organization name must be retyped exactly, and the Owner's password is required.
   * Members, invitations and workspaces are removed with it (database cascade).
   */
  async remove(ctx: OrgContext, input: DeleteOrganizationInput, ip?: string): Promise<void> {
    const org = await this.prisma.organization.findUnique({ where: { id: ctx.organizationId } });
    if (!org) throw new NotFoundException('Organization not found');
    if (input.confirmName.trim() !== org.name) {
      throw new BadRequestException({
        message: 'Validation failed',
        details: [{ field: 'confirmName', message: 'The name does not match' }],
      });
    }
    await this.passwords.confirm(ctx.userId, input.password);

    // Everything in the organization is removed by the database cascade; the uploaded files must be
    // removed from storage too, so remember them first.
    const storedFiles = await this.prisma.attachment.findMany({
      where: { organizationId: org.id },
      select: { storageKey: true },
    });
    await this.prisma.organization.delete({ where: { id: org.id } });
    await this.realtime.evictOrganization(org.id);
    await this.storage.deleteMany(storedFiles.map((f) => f.storageKey));
    // Recorded after deletion, so the audit row keeps the details in metadata (its org link is cleared).
    await this.audit.record({
      action: 'org.deleted',
      actorId: ctx.userId,
      targetType: 'organization',
      targetId: org.id,
      ip,
      metadata: { name: org.name, slug: org.slug },
    });
  }

  /** The Owner hands ownership to an existing member and becomes an Admin. */
  async transferOwnership(
    ctx: OrgContext,
    input: TransferOwnershipInput,
    ip?: string,
  ): Promise<void> {
    if (input.userId === ctx.userId) {
      throw new BadRequestException('You already own this organization');
    }
    await this.passwords.confirm(ctx.userId, input.password);

    const target = await this.prisma.organizationMember.findUnique({
      where: {
        organizationId_userId: { organizationId: ctx.organizationId, userId: input.userId },
      },
    });
    if (!target)
      throw new BadRequestException('The new owner must already be a member of this organization');

    await this.prisma.$transaction(async (tx) => {
      // The ownerId condition makes this fail safely if ownership changed a moment ago.
      const claimed = await tx.organization.updateMany({
        where: { id: ctx.organizationId, ownerId: ctx.userId },
        data: { ownerId: input.userId },
      });
      if (claimed.count !== 1) throw new ConflictException('Ownership has already changed');
      await tx.organizationMember.update({ where: { id: target.id }, data: { role: 'OWNER' } });
      await tx.organizationMember.update({
        where: {
          organizationId_userId: { organizationId: ctx.organizationId, userId: ctx.userId },
        },
        data: { role: 'ADMIN' },
      });
    });
    await this.audit.record({
      action: 'org.ownership_transferred',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'user',
      targetId: input.userId,
      ip,
    });
  }

  /** A member leaves on their own. The Owner must transfer ownership first. */
  async leave(ctx: OrgContext, ip?: string): Promise<void> {
    if (ctx.role === 'OWNER') {
      throw new ConflictException('Transfer ownership to another member before leaving');
    }
    await this.prisma.organizationMember.delete({
      where: { organizationId_userId: { organizationId: ctx.organizationId, userId: ctx.userId } },
    });
    await this.prisma.documentPermission.deleteMany({
      where: { userId: ctx.userId, document: { organizationId: ctx.organizationId } },
    });
    const left = await this.channels.removeUserFromOrganization(ctx.organizationId, ctx.userId);
    await this.realtime.evictUser(ctx.organizationId, ctx.userId);
    await this.chatEvents.leftOrganization(ctx.organizationId, ctx.userId, left);
    await this.audit.record({
      action: 'member.left',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'user',
      targetId: ctx.userId,
      ip,
    });
  }
}
