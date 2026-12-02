import { SetMetadata } from '@nestjs/common';
import type { Permission } from '@worksync/shared';

export const REQUIRED_PERMISSION_KEY = 'requiredPermission';

/**
 * Declares what a user needs to be allowed to call an organization route.
 * Use together with MembershipGuard:
 *   @UseGuards(MembershipGuard)
 *   @RequirePermission(Permission.MEMBER_MANAGE)
 *   @Delete('orgs/:orgId/members/:userId')
 */
export const RequirePermission = (permission: Permission) =>
  SetMetadata(REQUIRED_PERMISSION_KEY, permission);
