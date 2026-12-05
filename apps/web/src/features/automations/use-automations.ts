import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  CreateWorkflowInput,
  DryRunWorkflowInput,
  LabelDto,
  UpdateWorkflowInput,
  WorkflowExecutionStatus,
} from '@worksync/shared';
import { pk, useProjects } from '@/features/projects/use-projects';
import { projectsApi } from '@/features/projects/projects-api';
import { workflowsApi, type WorkflowListQuery } from './automations-api';

/** All keys sit under ['orgs', orgId, ...], so the live "something changed" hint refreshes them. */
export const wk = {
  all: (orgId: string) => ['orgs', orgId, 'workflows'] as const,
  list: (orgId: string, q: object) => ['orgs', orgId, 'workflows', 'list', q] as const,
  one: (orgId: string, id: string) => ['orgs', orgId, 'workflows', 'one', id] as const,
  executions: (orgId: string, id: string, status: string) =>
    ['orgs', orgId, 'workflows', 'executions', id, status] as const,
  execution: (orgId: string, id: string, executionId: string) =>
    ['orgs', orgId, 'workflows', 'execution', id, executionId] as const,
};

const PAGE = 25;

export function useWorkflowList(orgId: string, q: Omit<WorkflowListQuery, 'after' | 'limit'>) {
  return useInfiniteQuery({
    queryKey: wk.list(orgId, q),
    queryFn: ({ pageParam }) => workflowsApi.list(orgId, { ...q, after: pageParam, limit: PAGE }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function useWorkflow(orgId: string, id: string | undefined) {
  return useQuery({
    queryKey: wk.one(orgId, id ?? 'none'),
    queryFn: () => workflowsApi.get(orgId, id!),
    enabled: Boolean(id),
  });
}

export function useExecutionList(orgId: string, id: string, status?: WorkflowExecutionStatus) {
  return useInfiniteQuery({
    queryKey: wk.executions(orgId, id, status ?? 'all'),
    queryFn: ({ pageParam }) =>
      workflowsApi.executions(orgId, id, { status, before: pageParam, limit: PAGE }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
  });
}

export function useExecution(orgId: string, id: string, executionId: string) {
  return useQuery({
    queryKey: wk.execution(orgId, id, executionId),
    queryFn: () => workflowsApi.execution(orgId, id, executionId),
  });
}

export function useWorkflowMutations(orgId: string) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: wk.all(orgId) });
  return {
    create: useMutation({
      mutationFn: (input: CreateWorkflowInput) => workflowsApi.create(orgId, input),
      onSuccess: refresh,
    }),
    update: useMutation({
      mutationFn: (v: { id: string; input: UpdateWorkflowInput }) =>
        workflowsApi.update(orgId, v.id, v.input),
      onSuccess: refresh,
    }),
    setEnabled: useMutation({
      mutationFn: (v: { id: string; enabled: boolean }) =>
        v.enabled ? workflowsApi.enable(orgId, v.id) : workflowsApi.disable(orgId, v.id),
      onSuccess: refresh,
    }),
    archive: useMutation({
      mutationFn: (id: string) => workflowsApi.archive(orgId, id),
      onSuccess: refresh,
    }),
    retry: useMutation({
      mutationFn: (v: { id: string; executionId: string }) =>
        workflowsApi.retry(orgId, v.id, v.executionId),
      onSuccess: refresh,
    }),
    // A dry run changes nothing on the server, so nothing is refreshed.
    dryRun: useMutation({
      mutationFn: (input: DryRunWorkflowInput) => workflowsApi.dryRun(orgId, input),
    }),
  };
}

/**
 * Labels a workflow may use: those of its project, or (workspace-level) those of every active
 * project of the workspace. Each label remembers its project so a person can tell them apart.
 */
export function useScopeLabels(orgId: string, workspaceId: string, projectId: string | null) {
  const projects = useProjects(orgId, {});
  const scoped = (projects.data ?? []).filter(
    (p) => p.workspaceId === workspaceId && !p.archivedAt && (!projectId || p.id === projectId),
  );
  const results = useQueries({
    queries: scoped.map((p) => ({
      queryKey: pk.labels(orgId, p.id),
      queryFn: () => projectsApi.labels(orgId, p.id),
    })),
  });
  const labels: (LabelDto & { projectKey: string })[] = [];
  results.forEach((r, i) =>
    (r.data ?? []).forEach((l) => labels.push({ ...l, projectKey: scoped[i]!.key })),
  );
  return { labels, projects: scoped, isPending: projects.isPending };
}
