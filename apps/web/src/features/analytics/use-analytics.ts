import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { AnalyticsQuery } from '@worksync/shared';
import { analyticsApi } from './analytics-api';

/** Under ['orgs', orgId, ...], so a reconnect catch-up or an organization refresh re-reads them. */
export const ak = {
  all: (orgId: string) => ['orgs', orgId, 'analytics'] as const,
  one: (orgId: string, kind: 'tasks' | 'sprints' | 'workflows', q: AnalyticsQuery) =>
    ['orgs', orgId, 'analytics', kind, q] as const,
};

/** One query per report, all sharing the same filters. Nothing is fetched while they are invalid. */
export function useTaskAnalytics(orgId: string, q: AnalyticsQuery, enabled: boolean) {
  return useQuery({
    queryKey: ak.one(orgId, 'tasks', q),
    queryFn: () => analyticsApi.tasks(orgId, q),
    placeholderData: keepPreviousData,
    enabled,
  });
}
export function useSprintAnalytics(orgId: string, q: AnalyticsQuery, enabled: boolean) {
  return useQuery({
    queryKey: ak.one(orgId, 'sprints', q),
    queryFn: () => analyticsApi.sprints(orgId, q),
    placeholderData: keepPreviousData,
    enabled,
  });
}
export function useWorkflowAnalytics(orgId: string, q: AnalyticsQuery, enabled: boolean) {
  return useQuery({
    queryKey: ak.one(orgId, 'workflows', q),
    queryFn: () => analyticsApi.workflows(orgId, q),
    placeholderData: keepPreviousData,
    enabled,
  });
}
