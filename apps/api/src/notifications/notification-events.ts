/** Outbox message types that turn a change into a notification (handled by the worker). */
export const NOTIFY_TASK_ASSIGNED = 'notification.task_assigned';
export const NOTIFY_CHAT_MENTION = 'notification.chat_mention';
export const NOTIFY_WORKFLOW_FAILED = 'notification.workflow_failed';

export interface NotifyTaskAssignedPayload {
  taskId: string;
  projectId: string;
  recipientId: string;
  /** The person who assigned. Null for an automatic assignment (a workflow). */
  actorId: string | null;
}

export interface NotifyWorkflowFailedPayload {
  workflowId: string;
  executionId: string;
}

export interface NotifyChatMentionPayload {
  channelId: string;
  messageId: string;
  recipientId: string;
  /** The author of the message. */
  actorId: string;
}
