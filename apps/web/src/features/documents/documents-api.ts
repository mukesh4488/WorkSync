import type {
  CreateDocumentInput,
  DocumentDto,
  DocumentVersionDto,
  Paginated,
  UpdateDocumentInput,
} from '@worksync/shared';
import { api } from '@/lib/api';
import { toQuery } from '@/features/projects/projects-api';

export interface DocumentFilters {
  workspaceId?: string;
  projectId?: string;
  q?: string;
}

const base = (orgId: string) => `/organizations/${orgId}/documents`;

export const documentsApi = {
  list: (orgId: string, filters: DocumentFilters = {}) =>
    api.get<Paginated<DocumentDto>>(`${base(orgId)}${toQuery({ ...filters, limit: 100 })}`),
  get: async (orgId: string, id: string) =>
    (await api.get<{ document: DocumentDto }>(`${base(orgId)}/${id}`)).document,
  create: async (orgId: string, input: CreateDocumentInput) =>
    (await api.post<{ document: DocumentDto }>(base(orgId), input)).document,
  rename: async (orgId: string, id: string, input: UpdateDocumentInput) =>
    (await api.patch<{ document: DocumentDto }>(`${base(orgId)}/${id}`, input)).document,
  remove: (orgId: string, id: string) => api.delete<void>(`${base(orgId)}/${id}`),
  versions: async (orgId: string, id: string) =>
    (await api.get<{ versions: DocumentVersionDto[] }>(`${base(orgId)}/${id}/versions`)).versions,
  versionSnapshot: async (orgId: string, id: string, versionId: string) =>
    (await api.get<{ snapshot: string }>(`${base(orgId)}/${id}/versions/${versionId}`)).snapshot,
};
