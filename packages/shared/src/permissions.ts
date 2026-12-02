import { OrganizationRole } from './enums';

/**
 * Permissions are checked by the backend on every request (the frontend only
 * uses them to hide buttons). Matrix mirrors docs/ARCHITECTURE.md section 4.
 */
export const Permission = {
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
