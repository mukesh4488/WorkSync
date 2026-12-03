import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AuthModule } from '../auth/auth.module';
import { ChatModule } from '../chat/chat.module';
import { RealtimeGateway } from './realtime.gateway';
import { RealtimeInterceptor } from './realtime.interceptor';

/** The live connection and the "something changed" announcements. */
@Module({
  imports: [AuthModule, ChatModule],
  providers: [RealtimeGateway, { provide: APP_INTERCEPTOR, useClass: RealtimeInterceptor }],
})
export class RealtimeModule {}
