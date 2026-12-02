import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Permission } from '@worksync/shared';
import { MembershipGuard } from './membership.guard';
import { REQUIRED_PERMISSION_KEY } from './require-permission.decorator';

const ORG_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const USER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';

function setup(options: { role?: string; required?: Permission; params?: Record<string, string> }) {
  const findUnique = jest.fn().mockResolvedValue(options.role ? { role: options.role } : null);
  const prisma = { organizationMember: { findUnique } };
  const reflector = new Reflector();
  jest
    .spyOn(reflector, 'getAllAndOverride')
    .mockImplementation((key) => (key === REQUIRED_PERMISSION_KEY ? options.required : undefined));

  const req: Record<string, unknown> = {
    params: options.params ?? { orgId: ORG_ID },
    user: { id: USER_ID, email: 'a@example.com' },
    body: { organizationId: 'attacker-chosen-org' }, // must be ignored
  };
  const context = {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => undefined,
    getClass: () => undefined,
  } as unknown as ExecutionContext;

  const guard = new MembershipGuard(reflector, prisma as never);
  return { guard, context, req, findUnique };
}

describe('MembershipGuard', () => {
  it('looks up membership using the route org id and the logged-in user, not the body', async () => {
    const { guard, context, findUnique } = setup({ role: 'DEVELOPER' });
    await guard.canActivate(context);
    expect(findUnique).toHaveBeenCalledWith({
      where: { organizationId_userId: { organizationId: ORG_ID, userId: USER_ID } },
      select: { role: true },
    });
  });

  it('attaches the verified role to the request', async () => {
    const { guard, context, req } = setup({ role: 'ADMIN' });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(req.membership).toEqual({ organizationId: ORG_ID, role: 'ADMIN' });
  });

  it('answers 404 for non-members so the organization stays invisible', async () => {
    const { guard, context } = setup({});
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('answers 403 when the role lacks the required permission', async () => {
    const { guard, context } = setup({ role: 'VIEWER', required: Permission.CONTENT_WRITE });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows when the role has the required permission', async () => {
    const { guard, context } = setup({ role: 'OWNER', required: Permission.ORG_DELETE });
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  it('rejects a malformed organization id before touching the database', async () => {
    const { guard, context, findUnique } = setup({
      role: 'OWNER',
      params: { orgId: "1' OR '1'='1" },
    });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(BadRequestException);
    expect(findUnique).not.toHaveBeenCalled();
  });
});
