import type {
  AnalyticsQuery,
  SprintAnalyticsDto,
  TaskAnalyticsDto,
  WorkflowAnalyticsDto,
} from '@worksync/shared';
import { toQuery } from '@/features/projects/projects-api';
import { api } from '@/lib/api';

const base = (orgId: string) => `/organizations/${orgId}/analytics`;

/** Every backend call for analytics. All read-only; the server decides what each person may see. */
export const analyticsApi = {
  tasks: (orgId: string, q: AnalyticsQuery) =>
    api.get<TaskAnalyticsDto>(`${base(orgId)}/tasks${toQuery(q)}`),
  sprints: (orgId: string, q: AnalyticsQuery) =>
    api.get<SprintAnalyticsDto>(`${base(orgId)}/sprints${toQuery(q)}`),
  workflows: (orgId: string, q: AnalyticsQuery) =>
    api.get<WorkflowAnalyticsDto>(`${base(orgId)}/workflows${toQuery(q)}`),
};
