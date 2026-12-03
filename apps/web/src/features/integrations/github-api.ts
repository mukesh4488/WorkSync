import type {
  AttachRepositoryInput,
  AvailableRepositoryDto,
  GitHubConnectionDto,
  GitHubRepositoryDto,
} from '@worksync/shared';
import { api } from '@/lib/api';

const g = (orgId: string) => `/organizations/${orgId}/github`;

/** Every backend call for the GitHub integration. No GitHub token ever reaches the browser. */
export const githubApi = {
  status: (orgId: string) => api.get<GitHubConnectionDto>(g(orgId)),
  connect: async (orgId: string) => (await api.post<{ url: string }>(`${g(orgId)}/connect`)).url,
  disconnect: (orgId: string) => api.delete<void>(g(orgId)),
  available: async (orgId: string, page = 1) =>
    (
      await api.get<{ repositories: AvailableRepositoryDto[] }>(
        `${g(orgId)}/repositories/available?page=${page}`,
      )
    ).repositories,
  attach: async (orgId: string, input: AttachRepositoryInput) =>
    (await api.post<{ repository: GitHubRepositoryDto }>(`${g(orgId)}/repositories`, input))
      .repository,
  detach: (orgId: string, repositoryId: string) =>
    api.delete<void>(`${g(orgId)}/repositories/${repositoryId}`),
};
