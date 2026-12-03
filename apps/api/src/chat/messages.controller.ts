import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  editMessageSchema,
  listMessagesQuerySchema,
  Permission,
  sendMessageSchema,
  type EditMessageInput,
  type ListMessagesQuery,
  type MessageDto,
  type MessagePage,
  type SendMessageInput,
} from '@worksync/shared';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { SkipOrgHint } from '../realtime/skip-org-hint.decorator';
import { ChatEvents } from './chat-events';
import { MessagesService } from './messages.service';

@Controller('organizations/:orgId/channels/:channelId/messages')
@UseGuards(MembershipGuard)
@SkipOrgHint()
export class MessagesController {
  constructor(
    private readonly messages: MessagesService,
    private readonly events: ChatEvents,
  ) {}

  @Get()
  list(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Query(new ZodValidationPipe(listMessagesQuerySchema)) query: ListMessagesQuery,
  ): Promise<MessagePage> {
    return this.messages.list(ctx, channelId, query);
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post()
  async send(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Body(new ZodValidationPipe(sendMessageSchema)) body: SendMessageInput,
  ): Promise<{ message: MessageDto }> {
    const message = await this.messages.send(ctx, channelId, body);
    this.events.messageSaved('created', message);
    return { message };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Patch(':messageId')
  async edit(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @Body(new ZodValidationPipe(editMessageSchema)) body: EditMessageInput,
  ): Promise<{ message: MessageDto }> {
    const message = await this.messages.edit(ctx, channelId, messageId, body);
    this.events.messageSaved('updated', message);
    return { message };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(204)
  @Delete(':messageId')
  async remove(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ): Promise<void> {
    const gone = await this.messages.remove(ctx, channelId, messageId);
    this.events.messageDeleted(channelId, gone.messageId, gone.parentId);
  }
}
