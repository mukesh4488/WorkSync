import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { ChannelsController } from './channels.controller';
import { ChannelsService } from './channels.service';
import { ChatEvents } from './chat-events';
import { MessagesController } from './messages.controller';
import { MessagesService } from './messages.service';

@Module({
  imports: [QueueModule],
  controllers: [ChannelsController, MessagesController],
  providers: [ChannelsService, MessagesService, ChatEvents],
  exports: [ChannelsService, ChatEvents],
})
export class ChatModule {}
