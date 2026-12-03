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
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  addChannelMembersSchema,
  createChannelSchema,
  createDirectMessageSchema,
  listChannelsQuerySchema,
  Permission,
  updateChannelSchema,
  type AddChannelMembersInput,
  type ChannelDto,
  type ChannelMemberDto,
  type CreateChannelInput,
  type CreateDirectMessageInput,
  type ListChannelsQuery,
  type UpdateChannelInput,
} from '@worksync/shared';
import type { Request } from 'express';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { SkipOrgHint } from '../realtime/skip-org-hint.decorator';
import { ChatEvents } from './chat-events';
import { ChannelsService } from './channels.service';

/** Channels and direct messages. Every route is under an organization the caller belongs to. */
@Controller('organizations/:orgId')
@UseGuards(MembershipGuard)
@SkipOrgHint()
export class ChannelsController {
  constructor(
    private readonly channels: ChannelsService,
    private readonly events: ChatEvents,
  ) {}

  @Get('channels')
  async list(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(listChannelsQuerySchema)) query: ListChannelsQuery,
  ): Promise<{ channels: ChannelDto[] }> {
    return { channels: await this.channels.list(ctx, query) };
  }

  @Get('channels/:channelId')
  async get(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
  ): Promise<{ channel: ChannelDto }> {
    return { channel: await this.channels.get(ctx, channelId) };
  }

  @Get('channels/:channelId/members')
  async members(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
  ): Promise<{ members: ChannelMemberDto[] }> {
    return { members: await this.channels.listMembers(ctx, channelId) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('channels')
  async create(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(createChannelSchema)) body: CreateChannelInput,
    @Req() req: Request,
  ): Promise<{ channel: ChannelDto }> {
    const channel = await this.channels.create(ctx, body, req.ip);
    await this.events.channelsChanged(ctx.organizationId, channel);
    return { channel };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @Post('direct-messages')
  async openDirect(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(createDirectMessageSchema)) body: CreateDirectMessageInput,
  ): Promise<{ channel: ChannelDto }> {
    return { channel: await this.channels.openDirect(ctx, body.userId) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Patch('channels/:channelId')
  async update(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Body(new ZodValidationPipe(updateChannelSchema)) body: UpdateChannelInput,
    @Req() req: Request,
  ): Promise<{ channel: ChannelDto }> {
    const channel = await this.channels.update(ctx, channelId, body, req.ip);
    await this.events.channelsChanged(ctx.organizationId, channel);
    return { channel };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(204)
  @Delete('channels/:channelId')
  async remove(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Req() req: Request,
  ): Promise<void> {
    const { type, memberIds } = await this.channels.remove(ctx, channelId, req.ip);
    await this.events.channelDeleted(ctx.organizationId, channelId, type, memberIds);
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(200)
  @Post('channels/:channelId/join')
  async join(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
  ): Promise<{ channel: ChannelDto }> {
    const channel = await this.channels.join(ctx, channelId);
    await this.events.channelsChanged(ctx.organizationId, channel);
    return { channel };
  }

  @HttpCode(204)
  @Post('channels/:channelId/leave')
  async leave(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
  ): Promise<void> {
    const result = await this.channels.leave(ctx, channelId);
    await this.events.memberLeft(ctx.organizationId, result, ctx.userId);
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(200)
  @Post('channels/:channelId/members')
  async addMembers(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Body(new ZodValidationPipe(addChannelMembersSchema)) body: AddChannelMembersInput,
    @Req() req: Request,
  ): Promise<{ members: ChannelMemberDto[] }> {
    const members = await this.channels.addMembers(ctx, channelId, body, req.ip);
    await this.events.membersAdded(ctx.organizationId, channelId, body.userIds);
    return { members };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(204)
  @Delete('channels/:channelId/members/:userId')
  async removeMember(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: Request,
  ): Promise<void> {
    const result = await this.channels.removeMember(ctx, channelId, userId, req.ip);
    await this.events.memberLeft(ctx.organizationId, result, userId);
  }

  @HttpCode(204)
  @Post('channels/:channelId/read')
  async markRead(
    @OrgCtx() ctx: OrgContext,
    @Param('channelId', ParseUUIDPipe) channelId: string,
  ): Promise<void> {
    await this.channels.markRead(ctx, channelId);
  }
}
