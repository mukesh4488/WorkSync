import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma } from '@worksync/database';
import {
  type EditMessageInput,
  type ListMessagesQuery,
  type MessageDto,
  type MessagePage,
  type SendMessageInput,
} from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import {
  NOTIFY_CHAT_MENTION,
  type NotifyChatMentionPayload,
} from '../notifications/notification-events';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from '../queue/outbox.service';
import { toUserRef, userRefSelect } from '../projects/mappers';
import { canDeleteMessage, canEditMessage, canPost } from './channel-access';
import { ChannelsService } from './channels.service';

const messageInclude = {
  author: { select: userRefSelect },
  mentions: { select: { userId: true } },
} satisfies Prisma.MessageInclude;
type MessageRow = Prisma.MessageGetPayload<{ include: typeof messageInclude }>;

const MESSAGE_NOT_FOUND = 'Message not found';

/**
 * Messages and threads. Every method begins with ChannelsService.load(), so a caller who cannot
 * see the channel gets "channel not found" before anything about its messages is looked at, and
 * every message lookup also names the channel, so a message id of another channel is "not found".
 */
@Injectable()
export class MessagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly channels: ChannelsService,
    private readonly outbox: OutboxService,
  ) {}

  // ------------------------------------------------------------------- Mapping

  async toDtos(rows: MessageRow[]): Promise<MessageDto[]> {
    const topLevel = rows.filter((r) => r.parentId === null).map((r) => r.id);
    const stats =
      topLevel.length === 0
        ? []
        : await this.prisma.message.groupBy({
            by: ['parentId'],
            where: { parentId: { in: topLevel }, deletedAt: null },
            _count: { _all: true },
            _max: { createdAt: true },
          });
    const statBy = new Map(stats.map((s) => [s.parentId, s]));
    return rows.map((row) => {
      const stat = statBy.get(row.id);
      return {
        id: row.id,
        channelId: row.channelId,
        parentId: row.parentId,
        author: toUserRef(row.author),
        body: row.deletedAt ? '' : row.body,
        deleted: row.deletedAt !== null,
        mentions: row.deletedAt ? [] : row.mentions.map((m) => m.userId),
        editedAt: row.editedAt ? row.editedAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
        replyCount: stat?._count._all ?? 0,
        lastReplyAt: stat?._max.createdAt ? stat._max.createdAt.toISOString() : null,
      };
    });
  }

  private async dtoOf(messageId: string): Promise<MessageDto> {
    const row = await this.prisma.message.findUniqueOrThrow({
      where: { id: messageId },
      include: messageInclude,
    });
    return (await this.toDtos([row]))[0]!;
  }

  // -------------------------------------------------------------------- Reading

  /** A page of history, newest first by cursor; the messages inside a page are oldest first. */
  async list(ctx: OrgContext, channelId: string, query: ListMessagesQuery): Promise<MessagePage> {
    await this.channels.load(ctx, channelId);

    if (query.parentId) {
      const parent = await this.prisma.message.findFirst({
        where: { id: query.parentId, channelId, parentId: null },
        select: { id: true },
      });
      if (!parent) throw new NotFoundException(MESSAGE_NOT_FOUND);
    }
    const scope: Prisma.MessageWhereInput = {
      channelId,
      parentId: query.parentId ?? null,
    };

    let where = scope;
    if (query.before) {
      // The cursor must be a message of THIS list (same channel, same thread level).
      const cursor = await this.prisma.message.findFirst({
        where: { ...scope, id: query.before },
        select: { id: true, createdAt: true },
      });
      if (!cursor) throw new BadRequestException('Invalid cursor');
      where = {
        ...scope,
        OR: [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ],
      };
    }
    const rows = await this.prisma.message.findMany({
      where,
      include: messageInclude,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const hasMore = rows.length > query.limit;
    const page = rows.slice(0, query.limit).reverse();
    return {
      messages: await this.toDtos(page),
      nextCursor: hasMore ? page[0]!.id : null,
    };
  }

  // ------------------------------------------------------------------- Writing

  /** Only people who are in the channel can be mentioned; anything else is dropped silently. */
  private async mentionable(channelId: string, userIds: string[] | undefined, authorId: string) {
    const wanted = [...new Set(userIds ?? [])].filter((id) => id !== authorId);
    if (wanted.length === 0) return [];
    const members = await this.prisma.channelMember.findMany({
      where: { channelId, userId: { in: wanted } },
      select: { userId: true },
    });
    return members.map((m) => m.userId);
  }

  /**
   * One outbox message per newly mentioned person, in the message's own transaction. The message
   * carries ids only (never the text). `version` keeps the outbox key unique per edit, so a
   * mention that is removed and added again can be queued again; the notification itself has one
   * key per message and person, so it is never doubled.
   */
  private async notifyMentioned(
    tx: Prisma.TransactionClient,
    ctx: OrgContext,
    channelId: string,
    messageId: string,
    recipientIds: readonly string[],
    version: string,
  ) {
    for (const recipientId of recipientIds) {
      const payload: NotifyChatMentionPayload = {
        channelId,
        messageId,
        recipientId,
        actorId: ctx.userId,
      };
      await this.outbox.add(tx, {
        organizationId: ctx.organizationId,
        type: NOTIFY_CHAT_MENTION,
        payload: { ...payload },
        dedupeKey: `${NOTIFY_CHAT_MENTION}:${messageId}:${recipientId}:${version}`,
      });
    }
  }

  async send(ctx: OrgContext, channelId: string, input: SendMessageInput): Promise<MessageDto> {
    const { facts } = await this.channels.load(ctx, channelId);
    if (!canPost(facts)) {
      throw new ForbiddenException(
        facts.memberRole === null ? 'Join the channel to post' : 'You cannot post here',
      );
    }
    if (input.parentId) {
      // A reply goes under a top-level message of this same channel that still exists.
      const parent = await this.prisma.message.findFirst({
        where: { id: input.parentId, channelId, parentId: null, deletedAt: null },
        select: { id: true },
      });
      if (!parent) throw new NotFoundException(MESSAGE_NOT_FOUND);
    }
    const mentions = await this.mentionable(channelId, input.mentions, ctx.userId);
    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.message.create({
        data: {
          organizationId: ctx.organizationId,
          channelId,
          authorId: ctx.userId,
          body: input.body,
          parentId: input.parentId ?? null,
          mentions: { create: mentions.map((userId) => ({ userId })) },
        },
        select: { id: true },
      });
      await this.notifyMentioned(tx, ctx, channelId, row.id, mentions, 'new');
      return row;
    });
    return this.dtoOf(created.id);
  }

  private async findMessage(channelId: string, messageId: string) {
    const row = await this.prisma.message.findFirst({
      where: { id: messageId, channelId },
      select: { id: true, authorId: true, deletedAt: true, parentId: true },
    });
    if (!row) throw new NotFoundException(MESSAGE_NOT_FOUND);
    return row;
  }

  async edit(
    ctx: OrgContext,
    channelId: string,
    messageId: string,
    input: EditMessageInput,
  ): Promise<MessageDto> {
    const { facts } = await this.channels.load(ctx, channelId);
    const message = await this.findMessage(channelId, messageId);
    if (message.deletedAt) throw new NotFoundException(MESSAGE_NOT_FOUND);
    if (!canEditMessage(facts, message.authorId === ctx.userId)) {
      throw new ForbiddenException('You can only edit your own messages');
    }
    const mentions = await this.mentionable(channelId, input.mentions, ctx.userId);
    await this.prisma.$transaction(async (tx) => {
      const before = new Set(
        (await tx.messageMention.findMany({ where: { messageId }, select: { userId: true } })).map(
          (m) => m.userId,
        ),
      );
      await tx.messageMention.deleteMany({ where: { messageId } });
      const edited = await tx.message.update({
        where: { id: messageId },
        data: {
          body: input.body,
          editedAt: new Date(),
          mentions: { create: mentions.map((userId) => ({ userId })) },
        },
        select: { editedAt: true },
      });
      // Only people mentioned NOW and not before are told. Someone whose mention was removed is
      // not notified, and any earlier notification stops being shown (checked again on read).
      await this.notifyMentioned(
        tx,
        ctx,
        channelId,
        messageId,
        mentions.filter((id) => !before.has(id)),
        String(edited.editedAt?.getTime() ?? Date.now()),
      );
    });
    return this.dtoOf(messageId);
  }

  /** Erases the text at once; the row stays so a thread keeps its shape. */
  async remove(
    ctx: OrgContext,
    channelId: string,
    messageId: string,
  ): Promise<{ messageId: string; parentId: string | null }> {
    const { facts } = await this.channels.load(ctx, channelId);
    const message = await this.findMessage(channelId, messageId);
    if (!canDeleteMessage(facts, message.authorId === ctx.userId)) {
      throw new ForbiddenException('You cannot delete this message');
    }
    if (!message.deletedAt) {
      await this.prisma.$transaction([
        this.prisma.messageMention.deleteMany({ where: { messageId } }),
        this.prisma.message.update({
          where: { id: messageId },
          data: { body: '', deletedAt: new Date() },
        }),
      ]);
    }
    return { messageId, parentId: message.parentId };
  }
}
