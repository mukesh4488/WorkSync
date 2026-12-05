import { useMutation, useQuery } from '@tanstack/react-query';
import type { AiSummaryKind } from '@worksync/shared';
import { aiApi } from './ai-api';

/** Under ['orgs', orgId, ...], so an organization switch or a reconnect refresh re-reads it. */
export const aik = { status: (orgId: string) => ['orgs', orgId, 'ai', 'status'] as const };

export function useAiStatus(orgId: string) {
  return useQuery({
    queryKey: aik.status(orgId),
    queryFn: () => aiApi.status(orgId),
    staleTime: 60_000,
  });
}

/** A request costs money and counts against a limit, so it only ever runs when a person clicks. */
export function useAiSummary(orgId: string) {
  return useMutation({
    mutationFn: (v: { kind: AiSummaryKind; id: string }) => aiApi.summarize(orgId, v.kind, v.id),
  });
}

export function useAiRisks(orgId: string) {
  return useMutation({ mutationFn: (projectId: string) => aiApi.risks(orgId, projectId) });
}
