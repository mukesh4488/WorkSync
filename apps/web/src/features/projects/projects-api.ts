import type {
  ActivityDto,
  AddDependencyInput,
  AttachmentDto,
  CommentDto,
  CreateLabelInput,
  CreateProjectInput,
  CreateTaskInput,
  DeleteProjectInput,
  LabelDto,
  MoveTaskInput,
  OrgStats,
  Paginated,
  ProjectDto,
  ProjectMemberDto,
  TaskDetailDto,
  TaskHistoryDto,
  TaskSummaryDto,
  UpdateLabelInput,
  UpdateProjectInput,
  UpdateTaskInput,
} from '@worksync/shared';
import { api, apiDownload } from '@/lib/api';

/** Builds "?a=1&b=2" from an object, skipping empty values. */
export function toQuery(
  params: Record<string, string | number | boolean | undefined | null | string[]>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === false) continue;
    search.set(key, Array.isArray(value) ? value.join(',') : String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export type TaskFilters = {
  q?: string;
  status?: string[];
  priority?: string[];
  assignee?: string;
  labelId?: string;
  overdue?: boolean;
  dueAfter?: string;
  dueBefore?: string;
  includeSubtasks?: boolean;
  sort?: string;
  order?: 'asc' | 'desc';
  limit?: number;
  page?: number;
  projectId?: string;
  /** only tasks of this workspace's projects */
  workspaceId?: string;
  /** a sprint id, or "none" for the backlog (tasks in no open sprint) */
  sprintId?: string;
};

const o = (orgId: string) => `/organizations/${orgId}`;

export const projectsApi = {
  stats: async (orgId: string) => (await api.get<{ stats: OrgStats }>(`${o(orgId)}/stats`)).stats,

  list: async (
    orgId: string,
    filters: { q?: string; status?: string; includeArchived?: boolean; workspaceId?: string },
  ) =>
    (await api.get<{ projects: ProjectDto[] }>(`${o(orgId)}/projects${toQuery(filters)}`)).projects,
  get: async (orgId: string, projectId: string) =>
    (await api.get<{ project: ProjectDto }>(`${o(orgId)}/projects/${projectId}`)).project,
  create: async (orgId: string, input: CreateProjectInput) =>
    (await api.post<{ project: ProjectDto }>(`${o(orgId)}/projects`, input)).project,
  update: async (orgId: string, projectId: string, input: UpdateProjectInput) =>
    (await api.patch<{ project: ProjectDto }>(`${o(orgId)}/projects/${projectId}`, input)).project,
  archive: async (orgId: string, projectId: string, archived: boolean) =>
    (
      await api.post<{ project: ProjectDto }>(
        `${o(orgId)}/projects/${projectId}/${archived ? 'archive' : 'unarchive'}`,
      )
    ).project,
  remove: (orgId: string, projectId: string, input: DeleteProjectInput) =>
    api.delete<void>(`${o(orgId)}/projects/${projectId}`, input),

  members: async (orgId: string, projectId: string) =>
    (await api.get<{ members: ProjectMemberDto[] }>(`${o(orgId)}/projects/${projectId}/members`))
      .members,
  addMember: async (orgId: string, projectId: string, userId: string) =>
    (
      await api.post<{ members: ProjectMemberDto[] }>(`${o(orgId)}/projects/${projectId}/members`, {
        userId,
      })
    ).members,
  removeMember: (orgId: string, projectId: string, userId: string) =>
    api.delete<void>(`${o(orgId)}/projects/${projectId}/members/${userId}`),

  labels: async (orgId: string, projectId: string) =>
    (await api.get<{ labels: LabelDto[] }>(`${o(orgId)}/projects/${projectId}/labels`)).labels,
  createLabel: async (orgId: string, projectId: string, input: CreateLabelInput) =>
    (await api.post<{ label: LabelDto }>(`${o(orgId)}/projects/${projectId}/labels`, input)).label,
  updateLabel: async (orgId: string, projectId: string, labelId: string, input: UpdateLabelInput) =>
    (
      await api.patch<{ label: LabelDto }>(
        `${o(orgId)}/projects/${projectId}/labels/${labelId}`,
        input,
      )
    ).label,
  deleteLabel: (orgId: string, projectId: string, labelId: string) =>
    api.delete<void>(`${o(orgId)}/projects/${projectId}/labels/${labelId}`),

  activity: (orgId: string, projectId: string, page = 1) =>
    api.get<Paginated<ActivityDto>>(
      `${o(orgId)}/projects/${projectId}/activity?page=${page}&limit=30`,
    ),
};

export const tasksApi = {
  /** Tasks of one project, or (projectId undefined) across the whole organization. */
  list: (orgId: string, projectId: string | undefined, filters: TaskFilters) =>
    api.get<Paginated<TaskSummaryDto>>(
      `${o(orgId)}${projectId ? `/projects/${projectId}` : ''}/tasks${toQuery(filters)}`,
    ),
  get: async (orgId: string, taskId: string) =>
    (await api.get<{ task: TaskDetailDto }>(`${o(orgId)}/tasks/${taskId}`)).task,
  create: async (orgId: string, projectId: string, input: CreateTaskInput) =>
    (await api.post<{ task: TaskDetailDto }>(`${o(orgId)}/projects/${projectId}/tasks`, input))
      .task,
  update: async (orgId: string, taskId: string, input: UpdateTaskInput) =>
    (await api.patch<{ task: TaskDetailDto }>(`${o(orgId)}/tasks/${taskId}`, input)).task,
  move: async (orgId: string, taskId: string, input: MoveTaskInput) =>
    (await api.post<{ task: TaskDetailDto }>(`${o(orgId)}/tasks/${taskId}/move`, input)).task,
  remove: (orgId: string, taskId: string) => api.delete<void>(`${o(orgId)}/tasks/${taskId}`),
  setAssignees: async (orgId: string, taskId: string, userIds: string[]) =>
    (await api.put<{ task: TaskDetailDto }>(`${o(orgId)}/tasks/${taskId}/assignees`, { userIds }))
      .task,
  setLabels: async (orgId: string, taskId: string, labelIds: string[]) =>
    (await api.put<{ task: TaskDetailDto }>(`${o(orgId)}/tasks/${taskId}/labels`, { labelIds }))
      .task,
  addDependency: async (orgId: string, taskId: string, input: AddDependencyInput) =>
    (await api.post<{ task: TaskDetailDto }>(`${o(orgId)}/tasks/${taskId}/dependencies`, input))
      .task,
  removeDependency: async (orgId: string, taskId: string, dependsOnTaskId: string) =>
    (
      await api.delete<{ task: TaskDetailDto }>(
        `${o(orgId)}/tasks/${taskId}/dependencies/${dependsOnTaskId}`,
      )
    ).task,
  history: async (orgId: string, taskId: string) =>
    (await api.get<{ history: TaskHistoryDto[] }>(`${o(orgId)}/tasks/${taskId}/history`)).history,

  uploadAttachment: async (orgId: string, taskId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return (
      await api.upload<{ attachment: AttachmentDto }>(
        `${o(orgId)}/tasks/${taskId}/attachments`,
        form,
      )
    ).attachment;
  },
  downloadAttachment: (orgId: string, taskId: string, attachmentId: string) =>
    apiDownload(`${o(orgId)}/tasks/${taskId}/attachments/${attachmentId}/download`),
  deleteAttachment: (orgId: string, taskId: string, attachmentId: string) =>
    api.delete<void>(`${o(orgId)}/tasks/${taskId}/attachments/${attachmentId}`),

  comments: async (orgId: string, taskId: string) =>
    (await api.get<{ comments: CommentDto[] }>(`${o(orgId)}/tasks/${taskId}/comments`)).comments,
  addComment: async (orgId: string, taskId: string, body: string) =>
    (await api.post<{ comment: CommentDto }>(`${o(orgId)}/tasks/${taskId}/comments`, { body }))
      .comment,
  editComment: async (orgId: string, taskId: string, commentId: string, body: string) =>
    (
      await api.patch<{ comment: CommentDto }>(
        `${o(orgId)}/tasks/${taskId}/comments/${commentId}`,
        { body },
      )
    ).comment,
  deleteComment: (orgId: string, taskId: string, commentId: string) =>
    api.delete<void>(`${o(orgId)}/tasks/${taskId}/comments/${commentId}`),
};
