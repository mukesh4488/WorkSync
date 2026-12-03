import { Injectable, Logger } from '@nestjs/common';
import {
  RT_CHAT_MESSAGE,
  type ChannelDto,
  type ChannelType,
  type ChatMessageEvent,
  type MessageDto,
} from '@worksync/shared';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import type { DetachResult } from './channels.service';

/**
 * Tells connected browsers about chat changes and takes people out of live rooms the moment their
 * access ends. A failure here must never fail the request that already succeeded (the change is
 * saved), but it is logged; the browser also re-reads everything after a reconnect.
 */
@Injectable()
export class ChatEvents {
  private readonly logger = new Logger(ChatEvents.name);

  constructor(
    private readonly realtime: RealtimeService,
    private readonly prisma: PrismaService,
  ) {}

  private async safely(what: string, work: () => Promise<void> | void): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.logger.error(`Live update failed (${what})`, error as Error);
    }
  }

  private async memberIds(channelId: string): Promise<string[]> {
    const rows = await this.prisma.channelMember.findMany({
      where: { channelId },
      select: { userId: true },
    });
    return rows.map((r) => r.userId);
  }

  /** The message goes ONLY to the channel's live room, which people can enter only after the access check. */
  messageSaved(type: 'created' | 'updated', message: MessageDto): void {
    void this.safely('messageSaved', () => {
      const event: ChatMessageEvent = { type, message };
      this.realtime.emitToChannel(message.channelId, RT_CHAT_MESSAGE, event);
    });
  }

  messageDeleted(channelId: string, messageId: string, parentId: string | null): void {
    void this.safely('messageDeleted', () => {
      const event: ChatMessageEvent = { type: 'deleted', channelId, messageId, parentId };
      this.realtime.emitToChannel(channelId, RT_CHAT_MESSAGE, event);
    });
  }

  /** A channel was created or changed. Public: everyone in the organization may care. Others: only its members. */
  channelsChanged(organizationId: string, channel: Pick<ChannelDto, 'id' | 'type'>): Promise<void> {
    return this.safely('channelsChanged', async () => {
      const hint = { organizationId, channelId: channel.id };
      if (channel.type === 'PUBLIC') {
        this.realtime.hintChannels({ orgId: organizationId }, hint);
      } else {
        this.realtime.hintChannels({ userIds: await this.memberIds(channel.id) }, hint);
      }
    });
  }

  channelDeleted(
    organizationId: string,
    channelId: string,
    type: ChannelType,
    memberIds: string[],
  ): Promise<void> {
    return this.safely('channelDeleted', async () => {
      const hint = { organizationId, channelId };
      await this.realtime.evictChannel(organizationId, channelId);
      if (type === 'PUBLIC') this.realtime.hintChannels({ orgId: organizationId }, hint);
      else this.realtime.hintChannels({ userIds: memberIds }, hint);
    });
  }

  /** Several channels vanished at once (their workspace was deleted). */
  channelsRemoved(
    organizationId: string,
    channels: { id: string; type: ChannelType }[],
  ): Promise<void> {
    return this.safely('channelsRemoved', async () => {
      for (const channel of channels) {
        await this.realtime.evictChannel(organizationId, channel.id);
      }
      this.realtime.hintChannels({ orgId: organizationId }, { organizationId, channelId: null });
    });
  }

  /** Someone left or was removed: their live access ends now, and the others' member lists refresh. */
  memberLeft(organizationId: string, result: DetachResult, userId: string): Promise<void> {
    return this.safely('memberLeft', async () => {
      const hint = { organizationId, channelId: result.channelId };
      await this.realtime.evictFromChannel(organizationId, result.channelId, userId);
      if (result.deleted) await this.realtime.evictChannel(organizationId, result.channelId);
      this.realtime.hintChannels({ userIds: [userId], channelId: result.channelId }, hint);
      if (result.type === 'PUBLIC') this.realtime.hintChannels({ orgId: organizationId }, hint);
    });
  }

  membersAdded(organizationId: string, channelId: string, userIds: string[]): Promise<void> {
    return this.safely('membersAdded', () => {
      const hint = { organizationId, channelId };
      this.realtime.hintChannels({ userIds, channelId }, hint);
    });
  }

  /** A person left the organization (or was removed): out of every channel's live room there. */
  leftOrganization(organizationId: string, userId: string, results: DetachResult[]): Promise<void> {
    return this.safely('leftOrganization', async () => {
      for (const result of results) {
        if (result.deleted) await this.realtime.evictChannel(organizationId, result.channelId);
        this.realtime.hintChannels(
          { channelId: result.channelId },
          { organizationId, channelId: result.channelId },
        );
      }
    });
  }
}
