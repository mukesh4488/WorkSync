import { OrganizationRole, Permission, roleHasPermission } from '@worksync/shared';

describe('role permission matrix', () => {
  it('lets only the Owner delete the organization or transfer ownership', () => {
    for (const role of Object.values(OrganizationRole)) {
      const isOwner = role === 'OWNER';
      expect(roleHasPermission(role, Permission.ORG_DELETE)).toBe(isOwner);
      expect(roleHasPermission(role, Permission.ORG_TRANSFER_OWNERSHIP)).toBe(isOwner);
    }
  });

  it('lets only Owner and Admin manage members, workspaces, integrations and workflows', () => {
    const privileged = [
      Permission.MEMBER_MANAGE,
      Permission.WORKSPACE_MANAGE,
      Permission.INTEGRATION_MANAGE,
      Permission.WORKFLOW_MANAGE,
    ];
    for (const permission of privileged) {
      expect(roleHasPermission('OWNER', permission)).toBe(true);
      expect(roleHasPermission('ADMIN', permission)).toBe(true);
      for (const role of ['PROJECT_MANAGER', 'DEVELOPER', 'MEMBER', 'VIEWER'] as const) {
        expect(roleHasPermission(role, permission)).toBe(false);
      }
    }
  });

  it('lets Project Managers manage projects and sprints, but not Developers', () => {
    expect(roleHasPermission('PROJECT_MANAGER', Permission.PROJECT_MANAGE)).toBe(true);
    expect(roleHasPermission('PROJECT_MANAGER', Permission.SPRINT_MANAGE)).toBe(true);
    expect(roleHasPermission('DEVELOPER', Permission.PROJECT_MANAGE)).toBe(false);
    expect(roleHasPermission('MEMBER', Permission.SPRINT_MANAGE)).toBe(false);
  });

  it('lets everyone read, but Viewers cannot write', () => {
    for (const role of Object.values(OrganizationRole)) {
      expect(roleHasPermission(role, Permission.CONTENT_READ)).toBe(true);
    }
    expect(roleHasPermission('VIEWER', Permission.CONTENT_WRITE)).toBe(false);
    for (const role of ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'DEVELOPER', 'MEMBER'] as const) {
      expect(roleHasPermission(role, Permission.CONTENT_WRITE)).toBe(true);
    }
  });
});
