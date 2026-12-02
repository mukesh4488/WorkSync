import { z } from 'zod';
import type { InvitationStatus, OrganizationRole } from './enums';

// ---------------------------------------------------------------- Requests

/** Roles that can be given to a member (OWNER is only reachable via ownership transfer). */
export const ASSIGNABLE_ROLES = [
  'ADMIN',
  'PROJECT_MANAGER',
  'DEVELOPER',
  'MEMBER',
  'VIEWER',
] as const;
const assignableRoleSchema = z.enum(ASSIGNABLE_ROLES);

const nameSchema = z.string().trim().min(2, 'Name must be at least 2 characters').max(60);

export const createOrganizationSchema = z.object({ name: nameSchema });
export type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>;

export const updateOrganizationSchema = z.object({ name: nameSchema }).strict();
export type UpdateOrganizationInput = z.infer<typeof updateOrganizationSchema>;

/** Deleting an organization is irreversible: the user must retype its name AND their password. */
export const deleteOrganizationSchema = z.object({
  confirmName: z.string().min(1, 'Type the organization name to confirm'),
  password: z.string().min(1, 'Enter your password').max(128),
});
export type DeleteOrganizationInput = z.infer<typeof deleteOrganizationSchema>;

export const transferOwnershipSchema = z.object({
  userId: z.uuid(),
  password: z.string().min(1, 'Enter your password').max(128),
});
export type TransferOwnershipInput = z.infer<typeof transferOwnershipSchema>;

export const changeMemberRoleSchema = z.object({ role: assignableRoleSchema }).strict();
export type ChangeMemberRoleInput = z.infer<typeof changeMemberRoleSchema>;

export const createInvitationSchema = z.object({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email('Enter a valid email address')),
  role: assignableRoleSchema,
});
export type CreateInvitationInput = z.infer<typeof createInvitationSchema>;

/** The invitation secret. 43 chars = 32 random bytes in base64url. */
export const invitationTokenSchema = z.object({
  token: z.string().min(20).max(100),
});
export type InvitationTokenInput = z.infer<typeof invitationTokenSchema>;

export const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(60),
  description: z.string().trim().max(500).optional(),
});
export type CreateWorkspaceInput = z.infer<typeof createWorkspaceSchema>;

export const updateWorkspaceSchema = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .strict();
export type UpdateWorkspaceInput = z.infer<typeof updateWorkspaceSchema>;

// --------------------------------------------------------------- Responses

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  /** The current user's role in this organization. */
  role: OrganizationRole;
  createdAt: string;
}

export interface OrganizationDetail extends OrganizationSummary {
  ownerId: string;
  memberCount: number;
  workspaceCount: number;
}

export interface MemberDto {
  userId: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  role: OrganizationRole;
  joinedAt: string;
}

export interface InvitationDto {
  id: string;
  email: string;
  role: OrganizationRole;
  status: InvitationStatus;
  expiresAt: string;
  createdAt: string;
  invitedByName: string;
}

/** Returned once, when an invitation is created. The token is never shown again. */
export interface CreatedInvitationDto extends InvitationDto {
  token: string;
}

export interface InvitationPreview {
  organizationName: string;
  role: OrganizationRole;
  invitedEmail: string;
  invitedByName: string;
  expiresAt: string;
  /** Does the logged-in user's email match the invited email? Only then can they accept. */
  emailMatches: boolean;
}

export interface WorkspaceDto {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  createdAt: string;
}
