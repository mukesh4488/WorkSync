import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateDocumentInput, DocumentGrant, UpdateDocumentInput } from '@worksync/shared';
import { refreshOrg } from '@/features/projects/use-projects';
import { documentsApi, type DocumentFilters } from './documents-api';

/** Under ['orgs', orgId, …] so live updates and "refresh everything" reach documents too. */
export const dk = {
  list: (orgId: string, filters: object) => ['orgs', orgId, 'documents', filters] as const,
  one: (orgId: string, id: string) => ['orgs', orgId, 'document', id] as const,
  versions: (orgId: string, id: string) => ['orgs', orgId, 'document', id, 'versions'] as const,
  grants: (orgId: string, id: string) => ['orgs', orgId, 'document', id, 'grants'] as const,
  comments: (orgId: string, id: string) => ['orgs', orgId, 'document', id, 'comments'] as const,
};

export function useDocuments(orgId: string, filters: DocumentFilters) {
  return useQuery({
    queryKey: dk.list(orgId, filters),
    queryFn: () => documentsApi.list(orgId, filters),
    placeholderData: keepPreviousData,
  });
}

export function useDocument(orgId: string, id: string) {
  return useQuery({ queryKey: dk.one(orgId, id), queryFn: () => documentsApi.get(orgId, id) });
}

export function useDocumentVersions(orgId: string, id: string, enabled: boolean) {
  return useQuery({
    queryKey: dk.versions(orgId, id),
    queryFn: () => documentsApi.versions(orgId, id),
    enabled,
  });
}

export function useDocumentGrants(orgId: string, id: string, enabled: boolean) {
  return useQuery({
    queryKey: dk.grants(orgId, id),
    queryFn: () => documentsApi.grants(orgId, id),
    enabled,
    retry: false,
  });
}

export function useDocumentComments(orgId: string, id: string, enabled = true) {
  return useQuery({
    queryKey: dk.comments(orgId, id),
    queryFn: () => documentsApi.comments(orgId, id),
    enabled,
    retry: false,
  });
}

/** Sharing and comments. Each one refreshes the document, its shares and its comments. */
export function useSharingMutations(orgId: string, docId: string) {
  const qc = useQueryClient();
  const done = () => refreshOrg(qc, orgId);
  return {
    setRestricted: useMutation({
      mutationFn: (restricted: boolean) => documentsApi.setRestricted(orgId, docId, restricted),
      onSuccess: done,
    }),
    share: useMutation({
      mutationFn: ({ userId, level }: { userId: string; level: DocumentGrant }) =>
        documentsApi.share(orgId, docId, userId, level),
      onSuccess: done,
    }),
    unshare: useMutation({
      mutationFn: (userId: string) => documentsApi.unshare(orgId, docId, userId),
      onSuccess: done,
    }),
    addComment: useMutation({
      mutationFn: (body: string) => documentsApi.addComment(orgId, docId, body),
      onSuccess: done,
    }),
    updateComment: useMutation({
      mutationFn: ({
        commentId,
        ...change
      }: {
        commentId: string;
        body?: string;
        resolved?: boolean;
      }) => documentsApi.updateComment(orgId, docId, commentId, change),
      onSuccess: done,
    }),
    removeComment: useMutation({
      mutationFn: (commentId: string) => documentsApi.removeComment(orgId, docId, commentId),
      onSuccess: done,
    }),
  };
}

export function useDocumentMutations(orgId: string) {
  const qc = useQueryClient();
  const done = () => refreshOrg(qc, orgId);
  return {
    create: useMutation({
      mutationFn: (input: CreateDocumentInput) => documentsApi.create(orgId, input),
      onSuccess: done,
    }),
    rename: useMutation({
      mutationFn: ({ id, ...input }: { id: string } & UpdateDocumentInput) =>
        documentsApi.rename(orgId, id, input),
      onSuccess: done,
    }),
    remove: useMutation({
      mutationFn: (id: string) => documentsApi.remove(orgId, id),
      onSuccess: done,
    }),
  };
}
