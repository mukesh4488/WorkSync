import { Injectable, OnModuleInit } from '@nestjs/common';
import { Permission, roleHasPermission } from '@worksync/shared';
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxHandlerRegistry, type OutboxMessage } from '../queue/outbox-handlers';
import {
  NOTIFY_CHAT_MENTION,
  NOTIFY_TASK_ASSIGNED,
  NOTIFY_WORKFLOW_FAILED,
} from './notification-events';
import { NotificationsService, type CreatedNotification } from './notifications.service';

const assignedPayload = z.strictObject({
  taskId: z.uuid(),
  projectId: z.uuid(),
  recipientId: z.uuid(),
  actorId: z.uuid().nullable(),
});
const mentionPayload = z.strictObject({
  channelId: z.uuid(),
  messageId: z.uuid(),
  recipientId: z.uuid(),
  actorId: z.uuid(),
});
const failedPayload = z.strictObject({ workflowId: z.uuid(), executionId: z.uuid() });

/**
 * Turns the two outbox messages into notifications. The notification is saved in one
 * transaction; the live hint is sent only AFTER it commits. Delivery is "at least once", so a
 * repeat finds the same notification key and does nothing (and announces nothing). The last
 * statement of the transaction is the fence (ADR-040): a run that no longer owns the message rolls
 * back and writes nothing, whatever the dedupe key says.
 */
@Injectable()
export class NotificationEventHandler implements OnModuleInit {
  constructor(
    private readonly registry: OutboxHandlerRegistry,
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    this.registry.register(NOTIFY_TASK_ASSIGNED, (m) => this.taskAssigned(m));
    this.registry.register(NOTIFY_CHAT_MENTION, (m) => this.chatMention(m));
    this.registry.register(NOTIFY_WORKFLOW_FAILED, (m) => this.workflowFailed(m));
  }

  private parse<T>(schema: z.ZodType<T>, message: OutboxMessage): T {
    const parsed = schema.safeParse(message.payload);
    if (!parsed.success) throw new UnrecoverableError('Not a valid notification message');
    return parsed.data;
  }

  async taskAssigned(message: OutboxMessage): Promise<void> {
    const p = this.parse(assignedPayload, message);
    const created = await this.prisma.$transaction(async (tx) => {
      // The task must still exist, in this organization and project.
      const task = await tx.task.findFirst({
        where: { id: p.taskId, projectId: p.projectId, organizationId: message.organizationId },
        select: { id: true },
      });
      const made = task
        ? await this.notifications.notify(tx, {
            organizationId: message.organizationId,
            recipientId: p.recipientId,
            actorId: p.actorId,
            type: 'TASK_ASSIGNED',
            ref: { taskId: p.taskId, projectId: p.projectId },
            dedupeKey: `task_assigned:${message.id}`,
          })
        : null;
      await message.fence?.assertOwned(tx); // last statement: commit only while this run owns the message
      return made;
    });
    await this.notifications.announce([created]);
  }

  /**
   * Notifies a mentioned person, if they are STILL mentioned in the message as it is now (an
   * edit may have removed them), the message still exists, and they can still see the channel.
   * The key is one per message and person, so a repeat or a re-added mention never doubles it.
   */
  async chatMention(message: OutboxMessage): Promise<void> {
    const p = this.parse(mentionPayload, message);
    const created = await this.prisma.$transaction(async (tx) => {
      const found = await tx.message.findFirst({
        where: {
          id: p.messageId,
          channelId: p.channelId,
          organizationId: message.organizationId,
          deletedAt: null,
          mentions: { some: { userId: p.recipientId } },
        },
        select: { id: true },
      });
      if (!found) {
        await message.fence?.assertOwned(tx);
        return null;
      }
      const seen = await tx.channelMember.findFirst({
        where: { channelId: p.channelId, userId: p.recipientId },
        select: { role: true },
      });
      // Private channels and direct messages need membership. (Mentions only ever name members.)
      if (!seen) {
        await message.fence?.assertOwned(tx);
        return null;
      }
      const made = await this.notifications.notify(tx, {
        organizationId: message.organizationId,
        recipientId: p.recipientId,
        actorId: p.actorId,
        type: 'CHAT_MENTION',
        ref: { channelId: p.channelId, messageId: p.messageId },
        dedupeKey: `chat_mention:${p.messageId}:${p.recipientId}`,
      });
      await message.fence?.assertOwned(tx);
      return made;
    });
    await this.notifications.announce([created]);
  }

  async workflowFailed(message: OutboxMessage): Promise<void> {
    const p = this.parse(failedPayload, message);
    const created: (CreatedNotification | null)[] = [];
    await this.prisma.$transaction(async (tx) => {
      const run = await tx.workflowExecution.findFirst({
        where: {
          id: p.executionId,
          workflowId: p.workflowId,
          organizationId: message.organizationId,
        },
        select: { status: true, workflow: { select: { createdById: true } } },
      });
      // Only a finished, failed run notifies (a run that was retried by hand in the meantime
      // is no longer news).
      if (!run || run.status !== 'FAILED') {
        await message.fence?.assertOwned(tx);
        return;
      }
      const creator = run.workflow.createdById;
      const member = await tx.organizationMember.findUnique({
        where: {
          organizationId_userId: { organizationId: message.organizationId, userId: creator },
        },
        select: { role: true },
      });
      // Failures are for people who can still manage workflows.
      if (!member || !roleHasPermission(member.role, Permission.WORKFLOW_MANAGE)) {
        await message.fence?.assertOwned(tx);
        return;
      }
      created.push(
        await this.notifications.notify(tx, {
          organizationId: message.organizationId,
          recipientId: creator,
          actorId: null,
          type: 'WORKFLOW_RUN_FAILED',
          ref: { workflowId: p.workflowId, executionId: p.executionId },
          dedupeKey: `workflow_failed:${message.id}`,
        }),
      );
      await message.fence?.assertOwned(tx);
    });
    await this.notifications.announce(created);
  }
}
