import type {
  CreateSprintInput,
  SprintDto,
  SprintEventDto,
  SprintReport,
  SprintStatsDto,
  SprintStatus,
  UpdateSprintInput,
  VelocityPoint,
} from '@worksync/shared';
import { api } from '@/lib/api';
import { toQuery } from '@/features/projects/projects-api';

const s = (orgId: string) => `/organizations/${orgId}/sprints`;

export const sprintsApi = {
  list: async (orgId: string, filters: { workspaceId?: string; status?: SprintStatus }) =>
    (await api.get<{ sprints: SprintDto[] }>(`${s(orgId)}${toQuery(filters)}`)).sprints,
  get: async (orgId: string, id: string) =>
    (await api.get<{ sprint: SprintDto }>(`${s(orgId)}/${id}`)).sprint,
  create: async (orgId: string, input: CreateSprintInput) =>
    (await api.post<{ sprint: SprintDto }>(s(orgId), input)).sprint,
  update: async (orgId: string, id: string, input: UpdateSprintInput) =>
    (await api.patch<{ sprint: SprintDto }>(`${s(orgId)}/${id}`, input)).sprint,
  remove: (orgId: string, id: string) => api.delete<void>(`${s(orgId)}/${id}`),
  start: async (orgId: string, id: string) =>
    (await api.post<{ sprint: SprintDto }>(`${s(orgId)}/${id}/start`)).sprint,
  complete: async (orgId: string, id: string, carryOverTo: string | null) =>
    (await api.post<{ sprint: SprintDto }>(`${s(orgId)}/${id}/complete`, { carryOverTo })).sprint,
  addTasks: (orgId: string, id: string, taskIds: string[]) =>
    api.post<{ sprint: SprintDto; added: number }>(`${s(orgId)}/${id}/tasks`, { taskIds }),
  removeTask: (orgId: string, id: string, taskId: string) =>
    api.delete<{ sprint: SprintDto }>(`${s(orgId)}/${id}/tasks/${taskId}`),
  stats: async (orgId: string, id: string) =>
    (await api.get<{ stats: SprintStatsDto }>(`${s(orgId)}/${id}/stats`)).stats,
  report: async (orgId: string, id: string) =>
    (await api.get<{ report: SprintReport }>(`${s(orgId)}/${id}/report`)).report,
  history: async (orgId: string, id: string) =>
    (await api.get<{ events: SprintEventDto[] }>(`${s(orgId)}/${id}/history`)).events,
  velocity: async (orgId: string, workspaceId?: string) =>
    (
      await api.get<{ velocity: VelocityPoint[] }>(
        `${s(orgId)}/velocity${toQuery({ workspaceId })}`,
      )
    ).velocity,
};
