import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type Invitation } from '@worksync/database';
import {
  assignableRoles,
  type CreatedInvitationDto,
  type CreateInvitationInput,
  type InvitationDto,
  type InvitationPreview,
  type OrganizationSummary,
} from '@worksync/shared';
import { randomBytes } from 'node:crypto';
import { TokenService } from '../auth/token.service';
import { AuditService } from '../common/audit/audit.service';
import type { AuthUser, OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

type InvitationWithInviter = Invitation & { invitedBy: { name: string } };

function toDto(inv: InvitationWithInviter): InvitationDto {
  return {
    id: inv.id,
    email: inv.email,
    role: inv.role,
    status: inv.status,
    expiresAt: inv.expiresAt.toISOString(),
    createdAt: inv.createdAt.toISOString(),
    invitedByName: inv.invitedBy.name,
  };
}

/**
 * Invitations work without email delivery (not built yet): the inviter receives a
 * private link containing a random secret, once, and shares it with the person.
 * Only the SHA-256 hash of the secret is stored, so a database leak cannot be used
 * to join an organization. To accept, you need the secret AND an account whose email
 * matches the invited address.
 */
@Injectable()
export class InvitationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // -------------------------------------------------- Admin side (inside an org)

  async create(
    ctx: OrgContext,
    input: CreateInvitationInput,
    ip?: string,
  ): Promise<CreatedInvitationDto> {
    // Only roles below your own can be offered (an Admin cannot invite another Admin).
    if (!assignableRoles(ctx.role).includes(input.role)) {
      throw new ForbiddenException('You cannot invite someone with that role');
    }

    const existingMember = await this.prisma.organizationMember.findFirst({
      where: { organizationId: ctx.organizationId, user: { email: input.email } },
    });
    if (existingMember) throw new ConflictException('This person is already a member');

    // Clear out stale invitations first, then refuse a second live one for the same email.
    await this.prisma.invitation.updateMany({
      where: {
        organizationId: ctx.organizationId,
        status: 'PENDING',
        expiresAt: { lte: new Date() },
      },
      data: { status: 'EXPIRED' },
    });
    const pending = await this.prisma.invitation.findFirst({
      where: { organizationId: ctx.organizationId, email: input.email, status: 'PENDING' },
    });
    if (pending) {
      throw new ConflictException(
        'This email already has a pending invitation. Revoke it first to send a new one.',
      );
    }

    const token = randomBytes(32).toString('base64url');
    const inv = await this.prisma.invitation.create({
      data: {
        organizationId: ctx.organizationId,
        email: input.email,
        role: input.role,
        tokenHash: TokenService.hashToken(token),
        invitedById: ctx.userId,
        expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
      },
      include: { invitedBy: { select: { name: true } } },
    });
    await this.audit.record({
      action: 'invitation.created',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'invitation',
      targetId: inv.id,
      ip,
      metadata: { email: input.email, role: input.role },
    });
    return { ...toDto(inv), token };
  }

  /** Pending, unexpired invitations. Never includes the secret. */
  async listPending(organizationId: string): Promise<InvitationDto[]> {
    const items = await this.prisma.invitation.findMany({
      where: { organizationId, status: 'PENDING', expiresAt: { gt: new Date() } },
      include: { invitedBy: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return items.map(toDto);
  }

  async revoke(ctx: OrgContext, invitationId: string, ip?: string): Promise<void> {
    // Filtering by organization: an id from another organization is just "not found".
    const inv = await this.prisma.invitation.findFirst({
      where: { id: invitationId, organizationId: ctx.organizationId },
    });
    if (!inv) throw new NotFoundException('Invitation not found');
    if (!assignableRoles(ctx.role).includes(inv.role)) {
      throw new ForbiddenException('You cannot revoke this invitation');
    }
    const revoked = await this.prisma.invitation.updateMany({
      where: { id: inv.id, status: 'PENDING' },
      data: { status: 'REVOKED', respondedAt: new Date() },
    });
    if (revoked.count !== 1) throw new ConflictException('This invitation is no longer pending');
    await this.audit.record({
      action: 'invitation.revoked',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'invitation',
      targetId: inv.id,
      ip,
    });
  }

  // ------------------------------------------------------- Invitee side

  /** Finds a live invitation by its secret. "Not found" for anything unusable, so nothing leaks. */
  private async findLiveByToken(token: string) {
    const inv = await this.prisma.invitation.findUnique({
      where: { tokenHash: TokenService.hashToken(token) },
      include: {
        invitedBy: { select: { name: true } },
        organization: { select: { id: true, name: true, slug: true, createdAt: true } },
      },
    });
    if (!inv || inv.status !== 'PENDING' || inv.expiresAt <= new Date()) {
      throw new NotFoundException('This invitation is invalid or has expired');
    }
    return inv;
  }

  async preview(user: AuthUser, token: string): Promise<InvitationPreview> {
    const inv = await this.findLiveByToken(token);
    return {
      organizationName: inv.organization.name,
      role: inv.role,
      invitedEmail: inv.email,
      invitedByName: inv.invitedBy.name,
      expiresAt: inv.expiresAt.toISOString(),
      emailMatches: inv.email === user.email.toLowerCase(),
    };
  }

  async accept(user: AuthUser, token: string, ip?: string): Promise<OrganizationSummary> {
    const inv = await this.findLiveByToken(token);
    if (inv.email !== user.email.toLowerCase()) {
      throw new ForbiddenException('This invitation was sent to a different email address');
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        // Only one request can flip PENDING -> ACCEPTED, so a link can never be used twice.
        const claimed = await tx.invitation.updateMany({
          where: { id: inv.id, status: 'PENDING' },
          data: { status: 'ACCEPTED', respondedAt: new Date() },
        });
        if (claimed.count !== 1) throw new ConflictException('This invitation was already used');
        await tx.organizationMember.create({
          data: { organizationId: inv.organizationId, userId: user.id, role: inv.role },
        });
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('You are already a member of this organization');
      }
      throw error;
    }
    await this.audit.record({
      action: 'invitation.accepted',
      actorId: user.id,
      organizationId: inv.organizationId,
      targetType: 'invitation',
      targetId: inv.id,
      ip,
    });
    return {
      id: inv.organization.id,
      name: inv.organization.name,
      slug: inv.organization.slug,
      role: inv.role,
      createdAt: inv.organization.createdAt.toISOString(),
    };
  }

  async reject(user: AuthUser, token: string, ip?: string): Promise<void> {
    const inv = await this.findLiveByToken(token);
    if (inv.email !== user.email.toLowerCase()) {
      throw new ForbiddenException('This invitation was sent to a different email address');
    }
    const rejected = await this.prisma.invitation.updateMany({
      where: { id: inv.id, status: 'PENDING' },
      data: { status: 'REJECTED', respondedAt: new Date() },
    });
    if (rejected.count !== 1) throw new ConflictException('This invitation was already used');
    await this.audit.record({
      action: 'invitation.rejected',
      actorId: user.id,
      organizationId: inv.organizationId,
      targetType: 'invitation',
      targetId: inv.id,
      ip,
    });
  }
}
