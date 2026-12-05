import type { NotificationDto, NotificationType } from '@worksync/shared';

/** Fixed wording only. A notification never carries text from the thing it points to. */
export const NOTIFICATION_TEXT: Record<NotificationType, { title: string; preference: string }> = {
  TASK_ASSIGNED: {
    title: 'A task was assigned to you',
    preference: 'Task assigned to me',
  },
  WORKFLOW_RUN_FAILED: {
    title: 'An automation run failed',
    preference: 'Automation run failed (for automations I created)',
  },
  CHAT_MENTION: {
    title: 'You were mentioned in a chat',
    preference: 'Mentioned in a chat',
  },
};

type Available = Extract<NotificationDto, { available: true }>;

/** Where a notification leads. Only ids from the notification are used; the page re-checks access. */
export function notificationPath(basePath: string, n: Available): string {
  switch (n.type) {
    case 'TASK_ASSIGNED': {
      const ref = n.ref as { taskId: string; projectId: string };
      return `${basePath}/projects/${ref.projectId}/board?task=${ref.taskId}`;
    }
    case 'WORKFLOW_RUN_FAILED': {
      const ref = n.ref as { workflowId: string; executionId: string };
      return `${basePath}/automations/${ref.workflowId}/history/${ref.executionId}`;
    }
    case 'CHAT_MENTION': {
      const ref = n.ref as { channelId: string };
      return `${basePath}/messages/${ref.channelId}`;
    }
  }
}

/** "99+" for large counts. */
export function badgeText(count: number, capped: boolean): string {
  return capped || count > 99 ? '99+' : String(count);
}

export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
