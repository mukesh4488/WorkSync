import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  listNotificationsQuerySchema,
  Permission,
  updateNotificationPreferencesSchema,
  type ListNotificationsQuery,
  type NotificationListDto,
  type NotificationPreferencesDto,
  type NotificationUnreadDto,
  type UpdateNotificationPreferencesInput,
} from '@worksync/shared';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { NotificationsService } from './notifications.service';

/** Everything here is about the logged-in person's OWN notifications in this organization. */
@Controller('organizations/:orgId/notifications')
@UseGuards(MembershipGuard)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @RequirePermission(Permission.CONTENT_READ)
  @Get()
  list(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(listNotificationsQuerySchema)) query: ListNotificationsQuery,
  ): Promise<NotificationListDto> {
    return this.notifications.list(ctx, query);
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Get('unread-count')
  unread(@OrgCtx() ctx: OrgContext): Promise<NotificationUnreadDto> {
    return this.notifications.unread(ctx);
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Get('preferences')
  preferences(@OrgCtx() ctx: OrgContext): Promise<NotificationPreferencesDto> {
    return this.notifications.preferences(ctx);
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Put('preferences')
  updatePreferences(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(updateNotificationPreferencesSchema))
    body: UpdateNotificationPreferencesInput,
  ): Promise<NotificationPreferencesDto> {
    return this.notifications.updatePreferences(ctx, body);
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Post('read-all')
  @HttpCode(200)
  readAll(@OrgCtx() ctx: OrgContext): Promise<{ marked: number }> {
    return this.notifications.markAllRead(ctx);
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Post(':id/read')
  @HttpCode(204)
  async read(@OrgCtx() ctx: OrgContext, @Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.notifications.markRead(ctx, id);
  }
}
