import type { AiRisksDto, AiStatusDto, AiSummaryDto, AiSummaryKind } from '@worksync/shared';
import { api } from '@/lib/api';

const base = (orgId: string) => `/organizations/${orgId}/ai`;

/** Every backend call for AI. The server decides what the model may see; the browser sends only an id. */
export const aiApi = {
  status: (orgId: string) => api.get<AiStatusDto>(`${base(orgId)}/status`),
  summarize: (orgId: string, kind: AiSummaryKind, id: string) =>
    api.post<AiSummaryDto>(`${base(orgId)}/summaries`, { kind, id }),
  risks: (orgId: string, projectId: string) =>
    api.post<AiRisksDto>(`${base(orgId)}/risks`, { projectId }),
};
