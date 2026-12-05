import type {
  NotificationListDto,
  NotificationPreferencesDto,
  NotificationUnreadDto,
  UpdateNotificationPreferencesInput,
} from '@worksync/shared';
import { toQuery } from '@/features/projects/projects-api';
import { api } from '@/lib/api';

const n = (orgId: string) => `/organizations/${orgId}/notifications`;

/** Every backend call for notifications. The server decides what each person may see. */
export const notificationsApi = {
  list: (orgId: string, q: { before?: string; limit?: number; unreadOnly?: boolean }) =>
    api.get<NotificationListDto>(
      `${n(orgId)}${toQuery({ ...q, unreadOnly: q.unreadOnly ? 'true' : undefined })}`,
    ),
  unread: (orgId: string) => api.get<NotificationUnreadDto>(`${n(orgId)}/unread-count`),
  markRead: (orgId: string, id: string) => api.post<void>(`${n(orgId)}/${id}/read`),
  markAllRead: (orgId: string) => api.post<{ marked: number }>(`${n(orgId)}/read-all`),
  preferences: (orgId: string) => api.get<NotificationPreferencesDto>(`${n(orgId)}/preferences`),
  updatePreferences: (orgId: string, input: UpdateNotificationPreferencesInput) =>
    api.put<NotificationPreferencesDto>(`${n(orgId)}/preferences`, input),
};
