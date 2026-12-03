import type {
  CreateDocumentInput,
  DocumentCommentDto,
  DocumentDto,
  DocumentGrant,
  DocumentGrantDto,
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
  setRestricted: async (orgId: string, id: string, restricted: boolean) =>
    (await api.put<{ document: DocumentDto }>(`${base(orgId)}/${id}/restricted`, { restricted }))
      .document,
  grants: async (orgId: string, id: string) =>
    (await api.get<{ grants: DocumentGrantDto[] }>(`${base(orgId)}/${id}/grants`)).grants,
  share: async (orgId: string, id: string, userId: string, level: DocumentGrant) =>
    (
      await api.put<{ grants: DocumentGrantDto[] }>(`${base(orgId)}/${id}/grants`, {
        userId,
        level,
      })
    ).grants,
  unshare: async (orgId: string, id: string, userId: string) =>
    (await api.delete<{ grants: DocumentGrantDto[] }>(`${base(orgId)}/${id}/grants/${userId}`))
      .grants,
  comments: async (orgId: string, id: string) =>
    (await api.get<{ comments: DocumentCommentDto[] }>(`${base(orgId)}/${id}/comments`)).comments,
  addComment: async (orgId: string, id: string, body: string) =>
    (await api.post<{ comment: DocumentCommentDto }>(`${base(orgId)}/${id}/comments`, { body }))
      .comment,
  updateComment: async (
    orgId: string,
    id: string,
    commentId: string,
    change: { body?: string; resolved?: boolean },
  ) =>
    (
      await api.patch<{ comment: DocumentCommentDto }>(
        `${base(orgId)}/${id}/comments/${commentId}`,
        change,
      )
    ).comment,
  removeComment: (orgId: string, id: string, commentId: string) =>
    api.delete<void>(`${base(orgId)}/${id}/comments/${commentId}`),
};
