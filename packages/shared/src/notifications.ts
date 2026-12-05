import { z } from 'zod';

// ================================================================================================
// Notifications (Phase 11, ADR-032).
//
// A notification stores ONLY ids (`ref`), never text from the thing it is about. What a person
// sees is looked up again, with an access check, each time they read it. Anything they can no
// longer open comes back as `available: false` with no type, no ids and no text.
// ================================================================================================

export const NOTIFICATION_TYPES = ['TASK_ASSIGNED', 'WORKFLOW_RUN_FAILED', 'CHAT_MENTION'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

const id = z.uuid();

/** The ids each kind of notification may carry. Strict: nothing else can be stored. */
export const notificationRefSchemas = {
  TASK_ASSIGNED: z.strictObject({ taskId: id, projectId: id }),
  WORKFLOW_RUN_FAILED: z.strictObject({ workflowId: id, executionId: id }),
  CHAT_MENTION: z.strictObject({ channelId: id, messageId: id }),
} as const satisfies Record<NotificationType, z.ZodType>;

export type NotificationRef<T extends NotificationType = NotificationType> = {
  [K in T]: z.infer<(typeof notificationRefSchemas)[K]>;
}[T];

export const NOTIFICATION_PAGE_DEFAULT = 20;
export const NOTIFICATION_PAGE_MAX = 50;
/** The unread number counts at most this many (the screen shows "99+"). */
export const NOTIFICATION_UNREAD_CAP = 99;

export const listNotificationsQuerySchema = z.strictObject({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(NOTIFICATION_PAGE_MAX)
    .default(NOTIFICATION_PAGE_DEFAULT),
  /** Id of the last item of the previous page (newest first). */
  before: id.optional(),
  unreadOnly: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});
export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>;

export const updateNotificationPreferencesSchema = z.strictObject({
  preferences: z
    .array(z.strictObject({ type: z.enum(NOTIFICATION_TYPES), inApp: z.boolean() }))
    .min(1)
    .max(NOTIFICATION_TYPES.length)
    .refine((a) => new Set(a.map((p) => p.type)).size === a.length, 'Each type only once'),
});
export type UpdateNotificationPreferencesInput = z.infer<
  typeof updateNotificationPreferencesSchema
>;

export type NotificationDto =
  | {
      id: string;
      available: true;
      type: NotificationType;
      actorId: string | null;
      ref: NotificationRef;
      createdAt: string;
      readAt: string | null;
    }
  | { id: string; available: false; createdAt: string; readAt: string | null };

export interface NotificationListDto {
  notifications: NotificationDto[];
  nextCursor: string | null;
}

export interface NotificationUnreadDto {
  count: number;
  /** True when there are more unread than `count` shows. */
  capped: boolean;
}

export interface NotificationPreferencesDto {
  preferences: { type: NotificationType; inApp: boolean }[];
}
