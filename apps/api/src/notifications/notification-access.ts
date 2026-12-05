import { Injectable } from '@nestjs/common';
import type { NotificationRef, NotificationType } from '@worksync/shared';

/** Answers: may this person open the thing the notification points to RIGHT NOW? */
export type NotificationAccessCheck = (
  who: { userId: string; organizationId: string },
  ref: NotificationRef,
) => Promise<boolean>;

/**
 * Each kind of notification registers its own access check (the same rule the screen it points
 * to uses). A kind with no check is treated as "not allowed": the registry fails closed, so a
 * new kind can never leak before its rule exists.
 */
@Injectable()
export class NotificationAccess {
  private readonly checks = new Map<NotificationType, NotificationAccessCheck>();

  register(type: NotificationType, check: NotificationAccessCheck): void {
    if (this.checks.has(type)) throw new Error(`A notification access check for "${type}" exists`);
    this.checks.set(type, check);
  }

  async canOpen(
    who: { userId: string; organizationId: string },
    type: NotificationType,
    ref: NotificationRef,
  ): Promise<boolean> {
    const check = this.checks.get(type);
    if (!check) return false;
    try {
      return await check(who, ref);
    } catch {
      return false; // when in doubt, show nothing
    }
  }
}
