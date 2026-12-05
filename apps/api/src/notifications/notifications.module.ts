import { Module, OnModuleInit } from '@nestjs/common';
import { Permission, roleHasPermission, type NotificationRef } from '@worksync/shared';
import { PrismaService } from '../prisma/prisma.service';
import { QueueModule } from '../queue/queue.module';
import { NotificationAccess } from './notification-access';
import { NotificationEventHandler } from './notification-event-handler';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

@Module({
  imports: [QueueModule],
  controllers: [NotificationsController],
  providers: [NotificationsService, NotificationAccess, NotificationEventHandler],
  exports: [NotificationsService, NotificationAccess],
})
export class NotificationsModule implements OnModuleInit {
  constructor(
    private readonly access: NotificationAccess,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * The rule for each kind, checked every time a notification is read. Every rule starts with
   * "still a member of this organization", and looks the thing up inside THAT organization.
   */
  onModuleInit(): void {
    this.access.register('TASK_ASSIGNED', async (who, ref) => {
      const r = ref as NotificationRef<'TASK_ASSIGNED'>;
      const [member, task] = await Promise.all([
        this.prisma.organizationMember.findUnique({
          where: {
            organizationId_userId: { organizationId: who.organizationId, userId: who.userId },
          },
          select: { id: true },
        }),
        this.prisma.task.findFirst({
          where: { id: r.taskId, projectId: r.projectId, organizationId: who.organizationId },
          select: { id: true },
        }),
      ]);
      return Boolean(member && task);
    });
    this.access.register('WORKFLOW_RUN_FAILED', async (who, ref) => {
      const r = ref as NotificationRef<'WORKFLOW_RUN_FAILED'>;
      const member = await this.prisma.organizationMember.findUnique({
        where: {
          organizationId_userId: { organizationId: who.organizationId, userId: who.userId },
        },
        select: { role: true },
      });
      // Failure details are for people who can manage workflows (Owner, Admin).
      if (!member || !roleHasPermission(member.role, Permission.WORKFLOW_MANAGE)) return false;
      const run = await this.prisma.workflowExecution.findFirst({
        where: {
          id: r.executionId,
          workflowId: r.workflowId,
          organizationId: who.organizationId,
        },
        select: { id: true },
      });
      return run !== null;
    });
  }
}
