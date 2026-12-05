import { Injectable, OnModuleInit } from '@nestjs/common';
import { Permission, roleHasPermission } from '@worksync/shared';
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxHandlerRegistry, type OutboxMessage } from '../queue/outbox-handlers';
import { NOTIFY_TASK_ASSIGNED, NOTIFY_WORKFLOW_FAILED } from './notification-events';
import { NotificationsService, type CreatedNotification } from './notifications.service';

const assignedPayload = z.strictObject({
  taskId: z.uuid(),
  projectId: z.uuid(),
  recipientId: z.uuid(),
  actorId: z.uuid().nullable(),
});
const failedPayload = z.strictObject({ workflowId: z.uuid(), executionId: z.uuid() });

/**
 * Turns the two outbox messages into notifications. The notification is saved in one
 * transaction; the live hint is sent only AFTER it commits. Delivery is "at least once", so a
 * repeat finds the same notification key and does nothing (and announces nothing).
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
      if (!task) return null;
      return this.notifications.notify(tx, {
        organizationId: message.organizationId,
        recipientId: p.recipientId,
        actorId: p.actorId,
        type: 'TASK_ASSIGNED',
        ref: { taskId: p.taskId, projectId: p.projectId },
        dedupeKey: `task_assigned:${message.id}`,
      });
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
      if (!run || run.status !== 'FAILED') return;
      const creator = run.workflow.createdById;
      const member = await tx.organizationMember.findUnique({
        where: {
          organizationId_userId: { organizationId: message.organizationId, userId: creator },
        },
        select: { role: true },
      });
      // Failures are for people who can still manage workflows.
      if (!member || !roleHasPermission(member.role, Permission.WORKFLOW_MANAGE)) return;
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
    });
    await this.notifications.announce(created);
  }
}
