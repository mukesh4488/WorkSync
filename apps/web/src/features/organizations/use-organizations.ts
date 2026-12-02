import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { orgApi } from './org-api';

/** Cache keys. Everything about one organization lives under ['orgs', orgId, ...]. */
export const orgKeys = {
  all: ['orgs'] as const,
  detail: (orgId: string) => ['orgs', orgId, 'detail'] as const,
  members: (orgId: string) => ['orgs', orgId, 'members'] as const,
  invitations: (orgId: string) => ['orgs', orgId, 'invitations'] as const,
  workspaces: (orgId: string) => ['orgs', orgId, 'workspaces'] as const,
};

/** The organizations the current user belongs to. */
export function useOrganizations() {
  return useQuery({ queryKey: orgKeys.all, queryFn: orgApi.list, staleTime: 60_000 });
}

export function useOrganizationDetail(orgId: string) {
  return useQuery({ queryKey: orgKeys.detail(orgId), queryFn: () => orgApi.get(orgId) });
}

export function useMembers(orgId: string) {
  return useQuery({ queryKey: orgKeys.members(orgId), queryFn: () => orgApi.members(orgId) });
}

export function useInvitations(orgId: string, enabled: boolean) {
  return useQuery({
    queryKey: orgKeys.invitations(orgId),
    queryFn: () => orgApi.invitations(orgId),
    enabled, // only Owners/Admins are allowed to see invitations
  });
}

export function useWorkspaces(orgId: string) {
  return useQuery({ queryKey: orgKeys.workspaces(orgId), queryFn: () => orgApi.workspaces(orgId) });
}

export function useCreateOrganization() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: orgApi.create,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKeys.all }),
  });
}

/** After any change inside an organization, refresh that organization's cached data. */
function useInvalidateOrg(orgId: string) {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ['orgs', orgId] });
}

export function useUpdateOrganization(orgId: string) {
  const queryClient = useQueryClient();
  const invalidate = useInvalidateOrg(orgId);
  return useMutation({
    mutationFn: (input: Parameters<typeof orgApi.update>[1]) => orgApi.update(orgId, input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orgKeys.all }); // the name appears in the switcher
      await invalidate();
    },
  });
}

export function useDeleteOrganization(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof orgApi.remove>[1]) => orgApi.remove(orgId, input),
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: ['orgs', orgId] });
      await queryClient.invalidateQueries({ queryKey: orgKeys.all });
    },
  });
}

export function useTransferOwnership(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof orgApi.transferOwnership>[1]) =>
      orgApi.transferOwnership(orgId, input),
    // My own role changed, so reload everything about organizations.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKeys.all }),
  });
}

export function useLeaveOrganization(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => orgApi.leave(orgId),
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: ['orgs', orgId] });
      await queryClient.invalidateQueries({ queryKey: orgKeys.all });
    },
  });
}

export function useChangeRole(orgId: string) {
  const invalidate = useInvalidateOrg(orgId);
  return useMutation({
    mutationFn: ({
      userId,
      role,
    }: {
      userId: string;
      role: Parameters<typeof orgApi.changeRole>[2]['role'];
    }) => orgApi.changeRole(orgId, userId, { role }),
    onSuccess: invalidate,
  });
}

export function useRemoveMember(orgId: string) {
  const invalidate = useInvalidateOrg(orgId);
  return useMutation({
    mutationFn: (userId: string) => orgApi.removeMember(orgId, userId),
    onSuccess: invalidate,
  });
}

export function useInvite(orgId: string) {
  const invalidate = useInvalidateOrg(orgId);
  return useMutation({
    mutationFn: (input: Parameters<typeof orgApi.invite>[1]) => orgApi.invite(orgId, input),
    onSuccess: invalidate,
  });
}

export function useRevokeInvitation(orgId: string) {
  const invalidate = useInvalidateOrg(orgId);
  return useMutation({
    mutationFn: (invitationId: string) => orgApi.revokeInvitation(orgId, invitationId),
    onSuccess: invalidate,
  });
}

export function useCreateWorkspace(orgId: string) {
  const invalidate = useInvalidateOrg(orgId);
  return useMutation({
    mutationFn: (input: Parameters<typeof orgApi.createWorkspace>[1]) =>
      orgApi.createWorkspace(orgId, input),
    onSuccess: invalidate,
  });
}

export function useUpdateWorkspace(orgId: string) {
  const invalidate = useInvalidateOrg(orgId);
  return useMutation({
    mutationFn: ({ id, ...input }: { id: string } & Parameters<typeof orgApi.updateWorkspace>[2]) =>
      orgApi.updateWorkspace(orgId, id, input),
    onSuccess: invalidate,
  });
}

export function useDeleteWorkspace(orgId: string) {
  const invalidate = useInvalidateOrg(orgId);
  return useMutation({
    mutationFn: (workspaceId: string) => orgApi.deleteWorkspace(orgId, workspaceId),
    onSuccess: invalidate,
  });
}

export function usePreviewInvitation(token: string) {
  return useQuery({
    queryKey: ['invitation-preview', token],
    queryFn: () => orgApi.previewInvitation(token),
    retry: false,
    staleTime: Infinity,
  });
}

export function useAcceptInvitation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: orgApi.acceptInvitation,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orgKeys.all }),
  });
}

export function useRejectInvitation() {
  return useMutation({ mutationFn: orgApi.rejectInvitation });
}
