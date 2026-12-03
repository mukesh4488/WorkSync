import { Module } from '@nestjs/common';
import { ChannelsController } from './channels.controller';
import { ChannelsService } from './channels.service';
import { ChatEvents } from './chat-events';
import { MessagesController } from './messages.controller';
import { MessagesService } from './messages.service';

@Module({
  controllers: [ChannelsController, MessagesController],
  providers: [ChannelsService, MessagesService, ChatEvents],
  exports: [ChannelsService, ChatEvents],
})
export class ChatModule {}
