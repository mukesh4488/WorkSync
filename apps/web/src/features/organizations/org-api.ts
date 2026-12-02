import type {
  ChangeMemberRoleInput,
  CreatedInvitationDto,
  CreateInvitationInput,
  CreateOrganizationInput,
  CreateWorkspaceInput,
  DeleteOrganizationInput,
  InvitationDto,
  InvitationPreview,
  MemberDto,
  OrganizationDetail,
  OrganizationSummary,
  TransferOwnershipInput,
  UpdateOrganizationInput,
  UpdateWorkspaceInput,
  WorkspaceDto,
} from '@worksync/shared';
import { api } from '@/lib/api';

/** Every backend call for organizations, members, invitations and workspaces. */
export const orgApi = {
  list: async () =>
    (await api.get<{ organizations: OrganizationSummary[] }>('/organizations')).organizations,
  create: async (input: CreateOrganizationInput) =>
    (await api.post<{ organization: OrganizationSummary }>('/organizations', input)).organization,
  get: async (orgId: string) =>
    (await api.get<{ organization: OrganizationDetail }>(`/organizations/${orgId}`)).organization,
  update: async (orgId: string, input: UpdateOrganizationInput) =>
    (await api.patch<{ organization: OrganizationDetail }>(`/organizations/${orgId}`, input))
      .organization,
  remove: (orgId: string, input: DeleteOrganizationInput) =>
    api.delete<void>(`/organizations/${orgId}`, input),
  transferOwnership: (orgId: string, input: TransferOwnershipInput) =>
    api.post<void>(`/organizations/${orgId}/transfer-ownership`, input),
  leave: (orgId: string) => api.post<void>(`/organizations/${orgId}/leave`),

  members: async (orgId: string) =>
    (await api.get<{ members: MemberDto[] }>(`/organizations/${orgId}/members`)).members,
  changeRole: async (orgId: string, userId: string, input: ChangeMemberRoleInput) =>
    (await api.patch<{ member: MemberDto }>(`/organizations/${orgId}/members/${userId}`, input))
      .member,
  removeMember: (orgId: string, userId: string) =>
    api.delete<void>(`/organizations/${orgId}/members/${userId}`),

  invitations: async (orgId: string) =>
    (await api.get<{ invitations: InvitationDto[] }>(`/organizations/${orgId}/invitations`))
      .invitations,
  invite: async (orgId: string, input: CreateInvitationInput) =>
    (
      await api.post<{ invitation: CreatedInvitationDto }>(
        `/organizations/${orgId}/invitations`,
        input,
      )
    ).invitation,
  revokeInvitation: (orgId: string, invitationId: string) =>
    api.delete<void>(`/organizations/${orgId}/invitations/${invitationId}`),

  previewInvitation: async (token: string) =>
    (await api.post<{ invitation: InvitationPreview }>('/invitations/preview', { token }))
      .invitation,
  acceptInvitation: async (token: string) =>
    (await api.post<{ organization: OrganizationSummary }>('/invitations/accept', { token }))
      .organization,
  rejectInvitation: (token: string) => api.post<void>('/invitations/reject', { token }),

  workspaces: async (orgId: string) =>
    (await api.get<{ workspaces: WorkspaceDto[] }>(`/organizations/${orgId}/workspaces`))
      .workspaces,
  createWorkspace: async (orgId: string, input: CreateWorkspaceInput) =>
    (await api.post<{ workspace: WorkspaceDto }>(`/organizations/${orgId}/workspaces`, input))
      .workspace,
  updateWorkspace: async (orgId: string, workspaceId: string, input: UpdateWorkspaceInput) =>
    (
      await api.patch<{ workspace: WorkspaceDto }>(
        `/organizations/${orgId}/workspaces/${workspaceId}`,
        input,
      )
    ).workspace,
  deleteWorkspace: (orgId: string, workspaceId: string) =>
    api.delete<void>(`/organizations/${orgId}/workspaces/${workspaceId}`),
};
