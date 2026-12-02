import { OrganizationRole } from './enums';

/**
 * Permissions are checked by the backend on every request (the frontend only
 * uses them to hide buttons). Matrix mirrors docs/ARCHITECTURE.md section 4.
 */
export const Permission = {
  ORG_UPDATE: 'org:update',
  ORG_DELETE: 'org:delete',
  ORG_TRANSFER_OWNERSHIP: 'org:transfer-ownership',
  MEMBER_MANAGE: 'member:manage',
  WORKSPACE_MANAGE: 'workspace:manage',
  INTEGRATION_MANAGE: 'integration:manage',
  WORKFLOW_MANAGE: 'workflow:manage',
  PROJECT_MANAGE: 'project:manage',
  SPRINT_MANAGE: 'sprint:manage',
  CONTENT_WRITE: 'content:write', // tasks, documents, messages, comments
  CONTENT_READ: 'content:read',
} as const;
export type Permission = (typeof Permission)[keyof typeof Permission];

const P = Permission;
const readOnly: Permission[] = [P.CONTENT_READ];
const contributor: Permission[] = [...readOnly, P.CONTENT_WRITE];
const projectManager: Permission[] = [...contributor, P.PROJECT_MANAGE, P.SPRINT_MANAGE];
const admin: Permission[] = [
  ...projectManager,
  P.ORG_UPDATE,
  P.MEMBER_MANAGE,
  P.WORKSPACE_MANAGE,
  P.INTEGRATION_MANAGE,
  P.WORKFLOW_MANAGE,
];
const owner: Permission[] = [...admin, P.ORG_DELETE, P.ORG_TRANSFER_OWNERSHIP];

export const ROLE_PERMISSIONS: Record<OrganizationRole, ReadonlySet<Permission>> = {
  OWNER: new Set(owner),
  ADMIN: new Set(admin),
  PROJECT_MANAGER: new Set(projectManager),
  DEVELOPER: new Set(contributor),
  MEMBER: new Set(contributor),
  VIEWER: new Set(readOnly),
};

export function roleHasPermission(role: OrganizationRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

/**
 * Role hierarchy, used to stop privilege escalation:
 * you may only manage people ranked BELOW you, and only hand out roles below your own.
 * (So an Admin cannot promote anyone to Admin, or demote/remove another Admin.)
 */
export const ROLE_RANK: Record<OrganizationRole, number> = {
  OWNER: 6,
  ADMIN: 5,
  PROJECT_MANAGER: 4,
  DEVELOPER: 3,
  MEMBER: 2,
  VIEWER: 1,
};

/** Can `actor` change the role of, or remove, a member who currently has `target` role? */
export function canManageMember(actor: OrganizationRole, target: OrganizationRole): boolean {
  return roleHasPermission(actor, Permission.MEMBER_MANAGE) && ROLE_RANK[actor] > ROLE_RANK[target];
}

/** Roles that `actor` may give to someone else. OWNER is never assignable (use ownership transfer). */
export function assignableRoles(actor: OrganizationRole): OrganizationRole[] {
  if (!roleHasPermission(actor, Permission.MEMBER_MANAGE)) return [];
  return (Object.keys(ROLE_RANK) as OrganizationRole[]).filter(
    (role) => role !== 'OWNER' && ROLE_RANK[role] < ROLE_RANK[actor],
  );
}
