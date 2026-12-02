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

/** Who is acting, and in which organization, with which VERIFIED role. */
export interface OrgContext {
  userId: string;
  organizationId: string;
  role: OrganizationRole;
}

/**
 * Injects the verified organization context (set by MembershipGuard):
 *   `@OrgCtx() ctx: OrgContext`. Always use this, never ids from the request body.
 */
export const OrgCtx = createParamDecorator((_data: unknown, ctx: ExecutionContext): OrgContext => {
  const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
  if (!req.membership) throw new Error('OrgCtx used on a route without MembershipGuard');
  return { userId: req.user.id, ...req.membership };
});

/** Injects the logged-in user into a controller method: `@CurrentUser() user: AuthUser`. */
export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  return ctx.switchToHttp().getRequest<AuthenticatedRequest>().user;
});
