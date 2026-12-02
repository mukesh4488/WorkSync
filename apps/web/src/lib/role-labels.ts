import type { OrganizationRole } from '@worksync/shared';

export const ROLE_LABELS: Record<OrganizationRole, string> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  PROJECT_MANAGER: 'Project Manager',
  DEVELOPER: 'Developer',
  MEMBER: 'Member',
  VIEWER: 'Viewer',
};

export const ROLE_DESCRIPTIONS: Record<OrganizationRole, string> = {
  OWNER: 'Full control, including deleting the organization',
  ADMIN: 'Manages members, workspaces, integrations and automations',
  PROJECT_MANAGER: 'Manages projects and sprints',
  DEVELOPER: 'Creates and edits tasks, documents and messages',
  MEMBER: 'Creates and edits tasks, documents and messages',
  VIEWER: 'Read-only access',
};
