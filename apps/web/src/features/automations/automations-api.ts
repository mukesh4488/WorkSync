import type {
  CreateWorkflowInput,
  DryRunResultDto,
  DryRunWorkflowInput,
  UpdateWorkflowInput,
  WorkflowDto,
  WorkflowExecutionDetailDto,
  WorkflowExecutionDto,
  WorkflowExecutionStatus,
} from '@worksync/shared';
import { api } from '@/lib/api';
import { toQuery } from '@/features/projects/projects-api';

const w = (orgId: string) => `/organizations/${orgId}/workflows`;

export type WorkflowListQuery = {
  workspaceId?: string;
  projectId?: string;
  enabled?: 'true' | 'false';
  archived?: 'true' | 'false';
  after?: string;
  limit?: number;
};

/** Every backend call for workflows. The server decides every rule; this only sends and receives. */
export const workflowsApi = {
  list: (orgId: string, q: WorkflowListQuery) =>
    api.get<{ workflows: WorkflowDto[]; nextCursor: string | null }>(`${w(orgId)}${toQuery(q)}`),
  get: async (orgId: string, id: string) =>
    (await api.get<{ workflow: WorkflowDto }>(`${w(orgId)}/${id}`)).workflow,
  create: async (orgId: string, input: CreateWorkflowInput) =>
    (await api.post<{ workflow: WorkflowDto }>(w(orgId), input)).workflow,
  update: async (orgId: string, id: string, input: UpdateWorkflowInput) =>
    (await api.patch<{ workflow: WorkflowDto }>(`${w(orgId)}/${id}`, input)).workflow,
  enable: async (orgId: string, id: string) =>
    (await api.post<{ workflow: WorkflowDto }>(`${w(orgId)}/${id}/enable`)).workflow,
  disable: async (orgId: string, id: string) =>
    (await api.post<{ workflow: WorkflowDto }>(`${w(orgId)}/${id}/disable`)).workflow,
  archive: async (orgId: string, id: string) =>
    (await api.post<{ workflow: WorkflowDto }>(`${w(orgId)}/${id}/archive`)).workflow,
  dryRun: (orgId: string, input: DryRunWorkflowInput) =>
    api.post<DryRunResultDto>(`${w(orgId)}/dry-run`, input),
  executions: (
    orgId: string,
    id: string,
    q: { status?: WorkflowExecutionStatus; before?: string; limit?: number },
  ) =>
    api.get<{ executions: WorkflowExecutionDto[]; nextCursor: string | null }>(
      `${w(orgId)}/${id}/executions${toQuery(q)}`,
    ),
  execution: (orgId: string, id: string, executionId: string) =>
    api.get<WorkflowExecutionDetailDto>(`${w(orgId)}/${id}/executions/${executionId}`),
  retry: async (orgId: string, id: string, executionId: string) =>
    (
      await api.post<{ execution: WorkflowExecutionDto }>(
        `${w(orgId)}/${id}/executions/${executionId}/retry`,
      )
    ).execution,
};
