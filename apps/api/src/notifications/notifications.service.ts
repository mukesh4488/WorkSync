import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@worksync/database';
import {
  NOTIFICATION_TYPES,
  NOTIFICATION_UNREAD_CAP,
  notificationRefSchemas,
  type ListNotificationsQuery,
  type NotificationDto,
  type NotificationListDto,
  type NotificationPreferencesDto,
  type NotificationRef,
  type NotificationType,
  type NotificationUnreadDto,
  type UpdateNotificationPreferencesInput,
} from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { OrgChangeRelay } from '../realtime/org-change-relay';
import { NotificationAccess } from './notification-access';

/** What `notify` created, so the caller can announce it AFTER its transaction commits. */
export interface CreatedNotification {
  id: string;
  organizationId: string;
  recipientId: string;
}

export interface NewNotification {
  organizationId: string;
  recipientId: string;
  type: NotificationType;
  /** Who caused it; empty for the system. Nobody is notified about their own action. */
  actorId?: string | null;
  ref: NotificationRef;
  /** The same key twice = one notification (makes repeated deliveries safe). */
  dedupeKey: string;
}

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: NotificationAccess,
    private readonly relay: OrgChangeRelay,
  ) {}

  /**
   * Creates one notification, inside the caller's transaction. Safe to call twice with the same
   * `dedupeKey`. Returns null (and writes nothing) when the person turned this kind off, is not
   * a member of the organization, caused the event themselves, or already has this notification.
   * After the transaction COMMITS, pass what was created to `announce`.
   */
  async notify(
    tx: Prisma.TransactionClient,
    input: NewNotification,
  ): Promise<CreatedNotification | null> {
    if (input.actorId && input.actorId === input.recipientId) return null;
    const ref = notificationRefSchemas[input.type].parse(input.ref);
    const member = await tx.organizationMember.findUnique({
      where: {
        organizationId_userId: {
          organizationId: input.organizationId,
          userId: input.recipientId,
        },
      },
      select: { id: true },
    });
    if (!member) return null;
    const pref = await tx.notificationPreference.findUnique({
      where: {
        userId_organizationId_type: {
          userId: input.recipientId,
          organizationId: input.organizationId,
          type: input.type,
        },
      },
      select: { inApp: true },
    });
    if (pref && !pref.inApp) return null;
    const [created] = await tx.notification.createManyAndReturn({
      select: { id: true },
      data: {
        organizationId: input.organizationId,
        recipientId: input.recipientId,
        type: input.type,
        actorId: input.actorId ?? null,
        ref,
        dedupeKey: input.dedupeKey,
      },
      skipDuplicates: true,
    });
    return created
      ? { id: created.id, organizationId: input.organizationId, recipientId: input.recipientId }
      : null;
  }

  /**
   * Tells each recipient's open tabs that something new is waiting (ids only). Call it only
   * after the transaction that saved the notifications has committed. It never throws: if the
   * live channel is down the notification is still saved and appears on the next read.
   */
  async announce(created: readonly (CreatedNotification | null)[]): Promise<void> {
    await Promise.all(
      created.map((n) =>
        n
          ? this.relay.publishNotification(n.recipientId, {
              organizationId: n.organizationId,
              notificationId: n.id,
            })
          : undefined,
      ),
    );
  }

  /** Newest first. Access is checked again for every item, every time. */
  async list(ctx: OrgContext, query: ListNotificationsQuery): Promise<NotificationListDto> {
    const rows = await this.prisma.notification.findMany({
      where: {
        organizationId: ctx.organizationId,
        recipientId: ctx.userId,
        ...(query.before ? { id: { lt: query.before } } : {}),
        ...(query.unreadOnly ? { readAt: null } : {}),
      },
      orderBy: { id: 'desc' },
      take: query.limit + 1,
    });
    const page = rows.slice(0, query.limit);
    const notifications = await Promise.all(page.map((row) => this.toDto(ctx, row)));
    return {
      notifications,
      nextCursor: rows.length > query.limit ? page[page.length - 1]!.id : null,
    };
  }

  /** Counts only what the person can still open (from their newest 100 unread). */
  async unread(ctx: OrgContext): Promise<NotificationUnreadDto> {
    const rows = await this.prisma.notification.findMany({
      where: { organizationId: ctx.organizationId, recipientId: ctx.userId, readAt: null },
      orderBy: { id: 'desc' },
      take: NOTIFICATION_UNREAD_CAP + 1,
    });
    const visible = await Promise.all(
      rows.map((r) =>
        this.access.canOpen(ctx, r.type, r.ref as NotificationRef).then((ok) => (ok ? 1 : 0)),
      ),
    );
    const total = visible.reduce<number>((a, b) => a + b, 0);
    return {
      count: Math.min(total, NOTIFICATION_UNREAD_CAP),
      capped: total > NOTIFICATION_UNREAD_CAP,
    };
  }

  async markRead(ctx: OrgContext, id: string): Promise<void> {
    const where = { id, organizationId: ctx.organizationId, recipientId: ctx.userId };
    const { count } = await this.prisma.notification.updateMany({
      where: { ...where, readAt: null },
      data: { readAt: new Date() },
    });
    if (
      count === 0 &&
      !(await this.prisma.notification.findFirst({ where, select: { id: true } }))
    ) {
      throw new NotFoundException('Notification not found');
    }
  }

  async markAllRead(ctx: OrgContext): Promise<{ marked: number }> {
    const { count } = await this.prisma.notification.updateMany({
      where: { organizationId: ctx.organizationId, recipientId: ctx.userId, readAt: null },
      data: { readAt: new Date() },
    });
    return { marked: count };
  }

  async preferences(ctx: OrgContext): Promise<NotificationPreferencesDto> {
    const rows = await this.prisma.notificationPreference.findMany({
      where: { userId: ctx.userId, organizationId: ctx.organizationId },
    });
    const off = new Map(rows.map((r) => [r.type, r.inApp]));
    return {
      preferences: NOTIFICATION_TYPES.map((type) => ({ type, inApp: off.get(type) ?? true })),
    };
  }

  async updatePreferences(
    ctx: OrgContext,
    input: UpdateNotificationPreferencesInput,
  ): Promise<NotificationPreferencesDto> {
    await this.prisma.$transaction(
      input.preferences.map((p) =>
        this.prisma.notificationPreference.upsert({
          where: {
            userId_organizationId_type: {
              userId: ctx.userId,
              organizationId: ctx.organizationId,
              type: p.type,
            },
          },
          create: {
            userId: ctx.userId,
            organizationId: ctx.organizationId,
            type: p.type,
            inApp: p.inApp,
          },
          update: { inApp: p.inApp },
        }),
      ),
    );
    return this.preferences(ctx);
  }

  private async toDto(
    ctx: OrgContext,
    row: {
      id: string;
      type: NotificationType;
      actorId: string | null;
      ref: unknown;
      createdAt: Date;
      readAt: Date | null;
    },
  ): Promise<NotificationDto> {
    const base = {
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      readAt: row.readAt?.toISOString() ?? null,
    };
    const ref = row.ref as NotificationRef;
    if (!(await this.access.canOpen(ctx, row.type, ref))) return { ...base, available: false };
    return { ...base, available: true, type: row.type, actorId: row.actorId, ref };
  }
}
