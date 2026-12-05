import { Module } from '@nestjs/common';
import { NotificationAccess } from './notification-access';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

@Module({
  controllers: [NotificationsController],
  providers: [NotificationsService, NotificationAccess],
  exports: [NotificationsService, NotificationAccess],
})
export class NotificationsModule {}
