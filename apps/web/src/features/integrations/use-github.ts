import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AttachRepositoryInput } from '@worksync/shared';
import { refreshOrg } from '@/features/projects/use-projects';
import { githubApi } from './github-api';

/** Cache keys, all under ['orgs', orgId, ...] so a live "something changed" hint refreshes them. */
export const gk = {
  status: (orgId: string) => ['orgs', orgId, 'github', 'status'] as const,
  available: (orgId: string) => ['orgs', orgId, 'github', 'available'] as const,
};

export function useGitHub(orgId: string) {
  return useQuery({ queryKey: gk.status(orgId), queryFn: () => githubApi.status(orgId) });
}

/** Only asked for when an administrator opens the picker, because it calls GitHub. */
export function useAvailableRepositories(orgId: string, enabled: boolean) {
  return useQuery({
    queryKey: gk.available(orgId),
    queryFn: () => githubApi.available(orgId),
    enabled,
    staleTime: 30_000,
  });
}

export function useGitHubMutations(orgId: string) {
  const qc = useQueryClient();
  const done = () => refreshOrg(qc, orgId);
  return {
    connect: useMutation({ mutationFn: () => githubApi.connect(orgId) }),
    disconnect: useMutation({ mutationFn: () => githubApi.disconnect(orgId), onSuccess: done }),
    attach: useMutation({
      mutationFn: (input: AttachRepositoryInput) => githubApi.attach(orgId, input),
      onSuccess: done,
    }),
    detach: useMutation({
      mutationFn: (repositoryId: string) => githubApi.detach(orgId, repositoryId),
      onSuccess: done,
    }),
  };
}
