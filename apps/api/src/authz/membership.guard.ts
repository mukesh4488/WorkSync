import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Permission, roleHasPermission } from '@worksync/shared';
import { z } from 'zod';
import { AuthenticatedRequest } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { REQUIRED_PERMISSION_KEY } from './require-permission.decorator';

const uuidSchema = z.uuid();

/**
 * TENANT ISOLATION lives here. For routes shaped like /organizations/:orgId/...
 *  1. Looks up the caller's membership in THAT organization (from the database,
 *     never from anything the client claims).
 *  2. Not a member -> 404, so outsiders cannot even learn that the organization exists.
 *  3. Member but missing the required permission -> 403.
 *  4. Stores the verified organization id and role on the request. Services must
 *     use these values, never an organization id from the request body.
 */
@Injectable()
export class MembershipGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const orgId = (req.params as Record<string, string | undefined>).orgId;
    if (!orgId || !uuidSchema.safeParse(orgId).success) {
      throw new BadRequestException('Invalid organization id');
    }
    if (!req.user) throw new ForbiddenException(); // JwtAuthGuard should always run first

    const membership = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId: req.user.id } },
      select: { role: true },
    });
    if (!membership) throw new NotFoundException('Organization not found');

    const required = this.reflector.getAllAndOverride<Permission | undefined>(
      REQUIRED_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (required && !roleHasPermission(membership.role, required)) {
      throw new ForbiddenException('You do not have permission to do this');
    }

    req.membership = { organizationId: orgId, role: membership.role };
    return true;
  }
}
