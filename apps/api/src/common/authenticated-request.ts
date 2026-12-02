import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { OrganizationRole } from '@worksync/shared';
import type { Request } from 'express';

export interface AuthUser {
  id: string;
  email: string;
}

export interface AuthenticatedRequest extends Request {
  user: AuthUser;
  /** Set by MembershipGuard on organization routes. */
  membership?: { organizationId: string; role: OrganizationRole };
}

/** Injects the logged-in user into a controller method: `@CurrentUser() user: AuthUser`. */
export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  return ctx.switchToHttp().getRequest<AuthenticatedRequest>().user;
});
