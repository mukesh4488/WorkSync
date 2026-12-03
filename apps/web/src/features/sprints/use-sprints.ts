import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateSprintInput, SprintStatus, UpdateSprintInput } from '@worksync/shared';
import { refreshOrg } from '@/features/projects/use-projects';
import { sprintsApi } from './sprints-api';

/** Cache keys, all under ['orgs', orgId, ...] so a live "something changed" hint refreshes them. */
export const sk = {
  list: (orgId: string, filters: object) => ['orgs', orgId, 'sprints', 'list', filters] as const,
  one: (orgId: string, id: string) => ['orgs', orgId, 'sprints', 'one', id] as const,
  stats: (orgId: string, id: string) => ['orgs', orgId, 'sprints', 'stats', id] as const,
  report: (orgId: string, id: string) => ['orgs', orgId, 'sprints', 'report', id] as const,
  history: (orgId: string, id: string) => ['orgs', orgId, 'sprints', 'history', id] as const,
  velocity: (orgId: string, workspaceId: string | undefined) =>
    ['orgs', orgId, 'sprints', 'velocity', workspaceId ?? 'all'] as const,
};

export function useSprints(
  orgId: string,
  filters: { workspaceId?: string; status?: SprintStatus },
  enabled = true,
) {
  return useQuery({
    queryKey: sk.list(orgId, filters),
    queryFn: () => sprintsApi.list(orgId, filters),
    enabled,
  });
}

export function useSprint(orgId: string, id: string) {
  return useQuery({ queryKey: sk.one(orgId, id), queryFn: () => sprintsApi.get(orgId, id) });
}

export function useSprintStats(orgId: string, id: string) {
  return useQuery({ queryKey: sk.stats(orgId, id), queryFn: () => sprintsApi.stats(orgId, id) });
}

export function useSprintReport(orgId: string, id: string, enabled: boolean) {
  return useQuery({
    queryKey: sk.report(orgId, id),
    queryFn: () => sprintsApi.report(orgId, id),
    enabled,
  });
}

export function useSprintHistory(orgId: string, id: string, enabled: boolean) {
  return useQuery({
    queryKey: sk.history(orgId, id),
    queryFn: () => sprintsApi.history(orgId, id),
    enabled,
  });
}

export function useVelocity(orgId: string, workspaceId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: sk.velocity(orgId, workspaceId),
    queryFn: () => sprintsApi.velocity(orgId, workspaceId),
    enabled,
  });
}

export function useSprintMutations(orgId: string) {
  const qc = useQueryClient();
  const done = () => refreshOrg(qc, orgId);
  return {
    create: useMutation({
      mutationFn: (input: CreateSprintInput) => sprintsApi.create(orgId, input),
      onSuccess: done,
    }),
    update: useMutation({
      mutationFn: ({ id, ...input }: { id: string } & UpdateSprintInput) =>
        sprintsApi.update(orgId, id, input),
      onSuccess: done,
    }),
    remove: useMutation({
      mutationFn: (id: string) => sprintsApi.remove(orgId, id),
      onSuccess: done,
    }),
    start: useMutation({
      mutationFn: (id: string) => sprintsApi.start(orgId, id),
      onSuccess: done,
    }),
    complete: useMutation({
      mutationFn: ({ id, carryOverTo }: { id: string; carryOverTo: string | null }) =>
        sprintsApi.complete(orgId, id, carryOverTo),
      onSuccess: done,
    }),
    addTasks: useMutation({
      mutationFn: ({ id, taskIds }: { id: string; taskIds: string[] }) =>
        sprintsApi.addTasks(orgId, id, taskIds),
      onSuccess: done,
    }),
    removeTask: useMutation({
      mutationFn: ({ id, taskId }: { id: string; taskId: string }) =>
        sprintsApi.removeTask(orgId, id, taskId),
      onSuccess: done,
    }),
  };
}
