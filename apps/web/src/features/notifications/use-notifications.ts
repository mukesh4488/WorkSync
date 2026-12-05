import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { NotificationType } from '@worksync/shared';
import { notificationsApi } from './notifications-api';

/** Under ['orgs', orgId, ...], so a reconnect catch-up or an organization refresh re-reads them. */
export const nk = {
  all: (orgId: string) => ['orgs', orgId, 'notifications'] as const,
  unread: (orgId: string) => ['orgs', orgId, 'notifications', 'unread'] as const,
  list: (orgId: string, unreadOnly: boolean) =>
    ['orgs', orgId, 'notifications', 'list', unreadOnly] as const,
  prefs: (orgId: string) => ['orgs', orgId, 'notifications', 'preferences'] as const,
};

const PAGE = 20;

/** The server is the source of truth: a live hint only makes us ask again. No polling. */
export function useUnreadCount(orgId: string) {
  return useQuery({ queryKey: nk.unread(orgId), queryFn: () => notificationsApi.unread(orgId) });
}

export function useNotificationList(orgId: string, unreadOnly: boolean, enabled = true) {
  return useInfiniteQuery({
    queryKey: nk.list(orgId, unreadOnly),
    queryFn: ({ pageParam }) =>
      notificationsApi.list(orgId, { before: pageParam, limit: PAGE, unreadOnly }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
  });
}

export function useMarkRead(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => notificationsApi.markRead(orgId, id),
    onSettled: () => qc.invalidateQueries({ queryKey: nk.all(orgId) }),
  });
}

export function useMarkAllRead(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => notificationsApi.markAllRead(orgId),
    onSettled: () => qc.invalidateQueries({ queryKey: nk.all(orgId) }),
  });
}

export function useNotificationPreferences(orgId: string) {
  return useQuery({
    queryKey: nk.prefs(orgId),
    queryFn: () => notificationsApi.preferences(orgId),
  });
}

export function useUpdatePreference(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (p: { type: NotificationType; inApp: boolean }) =>
      notificationsApi.updatePreferences(orgId, { preferences: [p] }),
    onSuccess: (data) => qc.setQueryData(nk.prefs(orgId), data),
    onSettled: () => qc.invalidateQueries({ queryKey: nk.prefs(orgId) }),
  });
}
