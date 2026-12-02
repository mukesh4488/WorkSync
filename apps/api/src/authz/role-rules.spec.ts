import { assignableRoles, canManageMember, OrganizationRole, ROLE_RANK } from '@worksync/shared';

const ROLES = Object.values(OrganizationRole);

describe('role hierarchy', () => {
  it('ranks roles from Owner down to Viewer', () => {
    const ordered = [...ROLES].sort((a, b) => ROLE_RANK[b] - ROLE_RANK[a]);
    expect(ordered).toEqual(['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'DEVELOPER', 'MEMBER', 'VIEWER']);
  });

  it('never lets anyone assign OWNER', () => {
    for (const role of ROLES) expect(assignableRoles(role)).not.toContain('OWNER');
  });

  it('never lets anyone assign a role equal to or above their own', () => {
    for (const actor of ROLES) {
      for (const assignable of assignableRoles(actor)) {
        expect(ROLE_RANK[assignable]).toBeLessThan(ROLE_RANK[actor]);
      }
    }
  });

  it('gives Owner every role but Owner, Admin only the roles below Admin, and the rest nothing', () => {
    expect(assignableRoles('OWNER')).toEqual([
      'ADMIN',
      'PROJECT_MANAGER',
      'DEVELOPER',
      'MEMBER',
      'VIEWER',
    ]);
    expect(assignableRoles('ADMIN')).toEqual(['PROJECT_MANAGER', 'DEVELOPER', 'MEMBER', 'VIEWER']);
    for (const role of ['PROJECT_MANAGER', 'DEVELOPER', 'MEMBER', 'VIEWER'] as const) {
      expect(assignableRoles(role)).toEqual([]);
    }
  });

  it('only allows managing strictly lower-ranked members', () => {
    expect(canManageMember('OWNER', 'ADMIN')).toBe(true);
    expect(canManageMember('ADMIN', 'ADMIN')).toBe(false);
    expect(canManageMember('ADMIN', 'OWNER')).toBe(false);
    expect(canManageMember('ADMIN', 'VIEWER')).toBe(true);
    expect(canManageMember('PROJECT_MANAGER', 'VIEWER')).toBe(false); // no member:manage permission
  });
});
