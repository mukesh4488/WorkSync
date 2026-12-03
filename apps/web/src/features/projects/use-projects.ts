import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import type {
  CreateLabelInput,
  CreateProjectInput,
  CreateTaskInput,
  DeleteProjectInput,
  MoveTaskInput,
  Paginated,
  TaskSummaryDto,
  UpdateLabelInput,
  UpdateProjectInput,
  UpdateTaskInput,
} from '@worksync/shared';
import { projectsApi, tasksApi, type TaskFilters } from './projects-api';

/**
 * Cache keys. Everything is stored under ['orgs', orgId, ...] so one call can refresh
 * all data of an organization after a change (only screens currently open refetch).
 */
export const pk = {
  org: (orgId: string) => ['orgs', orgId] as const,
  stats: (orgId: string) => ['orgs', orgId, 'stats'] as const,
  projects: (orgId: string, filters: object = {}) => ['orgs', orgId, 'projects', filters] as const,
  project: (orgId: string, projectId: string) => ['orgs', orgId, 'project', projectId] as const,
  members: (orgId: string, projectId: string) =>
    ['orgs', orgId, 'project', projectId, 'members'] as const,
  labels: (orgId: string, projectId: string) =>
    ['orgs', orgId, 'project', projectId, 'labels'] as const,
  activity: (orgId: string, projectId: string, page: number) =>
    ['orgs', orgId, 'project', projectId, 'activity', page] as const,
  tasks: (orgId: string, scope: string, filters: object) =>
    ['orgs', orgId, 'tasks', scope, filters] as const,
  task: (orgId: string, taskId: string) => ['orgs', orgId, 'task', taskId] as const,
  comments: (orgId: string, taskId: string) => ['orgs', orgId, 'task', taskId, 'comments'] as const,
  history: (orgId: string, taskId: string) => ['orgs', orgId, 'task', taskId, 'history'] as const,
};

/** Refresh every open screen's data for this organization. */
export const refreshOrg = (queryClient: QueryClient, orgId: string) =>
  queryClient.invalidateQueries({ queryKey: pk.org(orgId) });

// -------------------------------------------------------------------- queries

export function useOrgStats(orgId: string) {
  return useQuery({ queryKey: pk.stats(orgId), queryFn: () => projectsApi.stats(orgId) });
}

export function useProjects(
  orgId: string,
  filters: { q?: string; status?: string; includeArchived?: boolean },
) {
  return useQuery({
    queryKey: pk.projects(orgId, filters),
    queryFn: () => projectsApi.list(orgId, filters),
    placeholderData: keepPreviousData,
  });
}

export function useProject(orgId: string, projectId: string) {
  return useQuery({
    queryKey: pk.project(orgId, projectId),
    queryFn: () => projectsApi.get(orgId, projectId),
  });
}

export function useProjectMembers(orgId: string, projectId: string) {
  return useQuery({
    queryKey: pk.members(orgId, projectId),
    queryFn: () => projectsApi.members(orgId, projectId),
  });
}

export function useLabels(orgId: string, projectId: string | undefined) {
  return useQuery({
    queryKey: pk.labels(orgId, projectId ?? 'none'),
    queryFn: () => projectsApi.labels(orgId, projectId!),
    enabled: Boolean(projectId),
  });
}

export function useProjectActivity(orgId: string, projectId: string, page: number) {
  return useQuery({
    queryKey: pk.activity(orgId, projectId, page),
    queryFn: () => projectsApi.activity(orgId, projectId, page),
    placeholderData: keepPreviousData,
  });
}

/** Tasks of a project (projectId given) or of the whole organization (undefined). */
export function useTasks(orgId: string, projectId: string | undefined, filters: TaskFilters) {
  return useQuery({
    queryKey: pk.tasks(orgId, projectId ?? 'all', filters),
    queryFn: () => tasksApi.list(orgId, projectId, filters),
    placeholderData: keepPreviousData,
  });
}

export function useTask(orgId: string, taskId: string | null) {
  return useQuery({
    queryKey: pk.task(orgId, taskId ?? 'none'),
    queryFn: () => tasksApi.get(orgId, taskId!),
    enabled: Boolean(taskId),
  });
}

export function useTaskComments(orgId: string, taskId: string) {
  return useQuery({
    queryKey: pk.comments(orgId, taskId),
    queryFn: () => tasksApi.comments(orgId, taskId),
  });
}

export function useTaskHistory(orgId: string, taskId: string, enabled: boolean) {
  return useQuery({
    queryKey: pk.history(orgId, taskId),
    queryFn: () => tasksApi.history(orgId, taskId),
    enabled,
  });
}

// ------------------------------------------------------------------ mutations

export function useProjectMutations(orgId: string) {
  const qc = useQueryClient();
  const done = () => refreshOrg(qc, orgId);
  return {
    create: useMutation({
      mutationFn: (input: CreateProjectInput) => projectsApi.create(orgId, input),
      onSuccess: done,
    }),
    update: useMutation({
      mutationFn: ({ id, ...input }: { id: string } & UpdateProjectInput) =>
        projectsApi.update(orgId, id, input),
      onSuccess: done,
    }),
    archive: useMutation({
      mutationFn: ({ id, archived }: { id: string; archived: boolean }) =>
        projectsApi.archive(orgId, id, archived),
      onSuccess: done,
    }),
    remove: useMutation({
      mutationFn: ({ id, ...input }: { id: string } & DeleteProjectInput) =>
        projectsApi.remove(orgId, id, input),
      onSuccess: async (_d, vars) => {
        qc.removeQueries({ queryKey: pk.project(orgId, vars.id) });
        await done();
      },
    }),
    addMember: useMutation({
      mutationFn: ({ projectId, userId }: { projectId: string; userId: string }) =>
        projectsApi.addMember(orgId, projectId, userId),
      onSuccess: done,
    }),
    removeMember: useMutation({
      mutationFn: ({ projectId, userId }: { projectId: string; userId: string }) =>
        projectsApi.removeMember(orgId, projectId, userId),
      onSuccess: done,
    }),
    createLabel: useMutation({
      mutationFn: ({ projectId, ...input }: { projectId: string } & CreateLabelInput) =>
        projectsApi.createLabel(orgId, projectId, input),
      onSuccess: done,
    }),
    updateLabel: useMutation({
      mutationFn: ({
        projectId,
        labelId,
        ...input
      }: { projectId: string; labelId: string } & UpdateLabelInput) =>
        projectsApi.updateLabel(orgId, projectId, labelId, input),
      onSuccess: done,
    }),
    deleteLabel: useMutation({
      mutationFn: ({ projectId, labelId }: { projectId: string; labelId: string }) =>
        projectsApi.deleteLabel(orgId, projectId, labelId),
      onSuccess: done,
    }),
  };
}

export function useTaskMutations(orgId: string) {
  const qc = useQueryClient();
  const done = () => refreshOrg(qc, orgId);
  return {
    create: useMutation({
      mutationFn: ({ projectId, ...input }: { projectId: string } & CreateTaskInput) =>
        tasksApi.create(orgId, projectId, input),
      onSuccess: done,
    }),
    update: useMutation({
      mutationFn: ({ id, ...input }: { id: string } & UpdateTaskInput) =>
        tasksApi.update(orgId, id, input),
      onSuccess: done,
    }),
    remove: useMutation({
      mutationFn: (id: string) => tasksApi.remove(orgId, id),
      onSuccess: done,
    }),
    setAssignees: useMutation({
      mutationFn: ({ id, userIds }: { id: string; userIds: string[] }) =>
        tasksApi.setAssignees(orgId, id, userIds),
      onSuccess: done,
    }),
    setLabels: useMutation({
      mutationFn: ({ id, labelIds }: { id: string; labelIds: string[] }) =>
        tasksApi.setLabels(orgId, id, labelIds),
      onSuccess: done,
    }),
    addDependency: useMutation({
      mutationFn: ({ id, dependsOnTaskId }: { id: string; dependsOnTaskId: string }) =>
        tasksApi.addDependency(orgId, id, { dependsOnTaskId }),
      onSuccess: done,
    }),
    removeDependency: useMutation({
      mutationFn: ({ id, dependsOnTaskId }: { id: string; dependsOnTaskId: string }) =>
        tasksApi.removeDependency(orgId, id, dependsOnTaskId),
      onSuccess: done,
    }),
    uploadAttachment: useMutation({
      mutationFn: ({ id, file }: { id: string; file: File }) =>
        tasksApi.uploadAttachment(orgId, id, file),
      onSuccess: done,
    }),
    deleteAttachment: useMutation({
      mutationFn: ({ id, attachmentId }: { id: string; attachmentId: string }) =>
        tasksApi.deleteAttachment(orgId, id, attachmentId),
      onSuccess: done,
    }),
    addComment: useMutation({
      mutationFn: ({ id, body }: { id: string; body: string }) =>
        tasksApi.addComment(orgId, id, body),
      onSuccess: done,
    }),
    editComment: useMutation({
      mutationFn: ({ id, commentId, body }: { id: string; commentId: string; body: string }) =>
        tasksApi.editComment(orgId, id, commentId, body),
      onSuccess: done,
    }),
    deleteComment: useMutation({
      mutationFn: ({ id, commentId }: { id: string; commentId: string }) =>
        tasksApi.deleteComment(orgId, id, commentId),
      onSuccess: done,
    }),
  };
}

/**
 * Kanban move with an OPTIMISTIC update: the card jumps to its new place immediately, and is put
 * back (with an error message) if the server refuses. The server decides the final position.
 */
export function useMoveTask(orgId: string, projectId: string) {
  const qc = useQueryClient();
  const scope = ['orgs', orgId, 'tasks', projectId] as const;
  return useMutation({
    mutationFn: ({ id, ...input }: { id: string; localPosition: number } & MoveTaskInput) =>
      tasksApi.move(orgId, id, {
        status: input.status,
        afterTaskId: input.afterTaskId,
        beforeTaskId: input.beforeTaskId,
      }),
    onMutate: async (vars) => {
      await qc.cancelQueries({ queryKey: scope });
      const snapshots = qc.getQueriesData<Paginated<TaskSummaryDto>>({ queryKey: scope });
      qc.setQueriesData<Paginated<TaskSummaryDto>>({ queryKey: scope }, (old) =>
        old
          ? {
              ...old,
              items: old.items.map((t) =>
                t.id === vars.id ? { ...t, status: vars.status, position: vars.localPosition } : t,
              ),
            }
          : old,
      );
      return { snapshots };
    },
    onError: (_error, _vars, context) => {
      for (const [key, data] of context?.snapshots ?? []) qc.setQueryData(key, data);
    },
    onSettled: () => refreshOrg(qc, orgId),
  });
}
