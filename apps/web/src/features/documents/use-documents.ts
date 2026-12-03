import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateDocumentInput, UpdateDocumentInput } from '@worksync/shared';
import { refreshOrg } from '@/features/projects/use-projects';
import { documentsApi, type DocumentFilters } from './documents-api';

/** Under ['orgs', orgId, …] so live updates and "refresh everything" reach documents too. */
export const dk = {
  list: (orgId: string, filters: object) => ['orgs', orgId, 'documents', filters] as const,
  one: (orgId: string, id: string) => ['orgs', orgId, 'document', id] as const,
  versions: (orgId: string, id: string) => ['orgs', orgId, 'document', id, 'versions'] as const,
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
