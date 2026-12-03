import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@worksync/database';
import {
  channelNameKey,
  directMessageKey,
  type AddChannelMembersInput,
  type ChannelDto,
  type ChannelMemberDto,
  type ChannelType,
  type CreateChannelInput,
  type ListChannelsQuery,
  type UpdateChannelInput,
} from '@worksync/shared';
import { AuditService } from '../common/audit/audit.service';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { toUserRef, userRefSelect } from '../projects/mappers';
import {
  canDeleteChannel,
  canEditChannel,
  canJoin,
  canLeave,
  canManageMembers,
  canPost,
  canSee,
  type ChannelFacts,
} from './channel-access';

const channelInclude = (userId: string) =>
  ({
    members: { where: { userId }, select: { role: true, lastReadAt: true, joinedAt: true } },
    _count: { select: { members: true } },
  }) satisfies Prisma.ChannelInclude;
type ChannelRow = Prisma.ChannelGetPayload<{ include: ReturnType<typeof channelInclude> }>;

/** A channel the caller is allowed to see, plus what they may do in it. */
export interface LoadedChannel {
  row: ChannelRow;
  facts: ChannelFacts;
}

const NOT_FOUND = 'Channel not found';

/** What happened when someone was taken out of a channel. */
export interface DetachResult {
  channelId: string;
  type: ChannelType;
  /** A private channel left without members is deleted. */
  deleted: boolean;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/**
 * Channels and direct messages. THE rule for this whole module: every operation starts with
 * `load()`, which looks the channel up together with the caller's organization and membership and
 * answers "not found" for anything the caller may not see. So a private channel, a direct message
 * between two other people and a channel of another organization are indistinguishable from an id
 * that never existed. The rulebook itself lives in channel-access.ts.
 */
@Injectable()
export class ChannelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------ Lookup

  async load(ctx: OrgContext, channelId: string): Promise<LoadedChannel> {
    const row = await this.prisma.channel.findFirst({
      where: { id: channelId, organizationId: ctx.organizationId },
      include: channelInclude(ctx.userId),
    });
    if (!row) throw new NotFoundException(NOT_FOUND);
    const facts = this.factsOf(ctx, row);
    if (!canSee(facts)) throw new NotFoundException(NOT_FOUND);
    return { row, facts };
  }

  private factsOf(ctx: OrgContext, row: ChannelRow): ChannelFacts {
    return { type: row.type, memberRole: row.members[0]?.role ?? null, orgRole: ctx.role };
  }

  // ------------------------------------------------------------------- Mapping

  /** Builds the response objects for several channels with a fixed number of queries. */
  async toDtos(ctx: OrgContext, rows: ChannelRow[]): Promise<ChannelDto[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const memberIds = rows.filter((r) => r.members.length > 0).map((r) => r.id);
    const directIds = rows.filter((r) => r.type === 'DIRECT').map((r) => r.id);

    const [unread, last, partners] = await Promise.all([
      memberIds.length === 0
        ? []
        : this.prisma.$queryRaw<{ channelId: string; n: number }[]>`
            SELECT m."channelId", COUNT(*)::int AS n
            FROM messages m
            JOIN channel_members cm ON cm."channelId" = m."channelId" AND cm."userId" = ${ctx.userId}::uuid
            WHERE m."channelId" = ANY(${memberIds}::uuid[])
              AND m."authorId" <> ${ctx.userId}::uuid
              AND m."deletedAt" IS NULL
              AND m."createdAt" > COALESCE(cm."lastReadAt", cm."joinedAt")
            GROUP BY m."channelId"`,
      this.prisma.message.groupBy({
        by: ['channelId'],
        where: { channelId: { in: ids }, deletedAt: null },
        _max: { createdAt: true },
      }),
      directIds.length === 0
        ? []
        : this.prisma.channelMember.findMany({
            where: { channelId: { in: directIds }, userId: { not: ctx.userId } },
            select: { channelId: true, user: { select: userRefSelect } },
          }),
    ]);
    const unreadBy = new Map(unread.map((u) => [u.channelId, u.n]));
    const lastBy = new Map(last.map((l) => [l.channelId, l._max.createdAt]));
    const partnerBy = new Map(partners.map((p) => [p.channelId, toUserRef(p.user)]));

    return rows.map((row) => {
      const facts = this.factsOf(ctx, row);
      const lastAt = lastBy.get(row.id);
      return {
        id: row.id,
        type: row.type,
        name: row.name,
        description: row.description,
        workspaceId: row.workspaceId,
        directUser: partnerBy.get(row.id) ?? null,
        isMember: facts.memberRole !== null,
        role: facts.memberRole,
        memberCount: row._count.members,
        unreadCount: unreadBy.get(row.id) ?? 0,
        lastMessageAt: lastAt ? lastAt.toISOString() : null,
        canPost: canPost(facts),
        canManage: canEditChannel(facts),
        createdAt: row.createdAt.toISOString(),
      };
    });
  }

  private async dtoOf(ctx: OrgContext, channelId: string): Promise<ChannelDto> {
    const { row } = await this.load(ctx, channelId);
    return (await this.toDtos(ctx, [row]))[0]!;
  }

  // -------------------------------------------------------------------- Reading

  async list(ctx: OrgContext, query: ListChannelsQuery): Promise<ChannelDto[]> {
    const where: Prisma.ChannelWhereInput =
      query.scope === 'browse'
        ? {
            organizationId: ctx.organizationId,
            type: 'PUBLIC',
            members: { none: { userId: ctx.userId } },
          }
        : { organizationId: ctx.organizationId, members: { some: { userId: ctx.userId } } };
    const rows = await this.prisma.channel.findMany({
      where,
      include: channelInclude(ctx.userId),
      orderBy: [{ type: 'asc' }, { nameKey: 'asc' }, { createdAt: 'asc' }],
      take: 500,
    });
    return this.toDtos(ctx, rows);
  }

  async get(ctx: OrgContext, channelId: string): Promise<ChannelDto> {
    return this.dtoOf(ctx, channelId);
  }

  async listMembers(ctx: OrgContext, channelId: string): Promise<ChannelMemberDto[]> {
    await this.load(ctx, channelId);
    const members = await this.prisma.channelMember.findMany({
      where: { channelId },
      include: { user: { select: userRefSelect } },
      orderBy: [{ role: 'asc' }, { joinedAt: 'asc' }],
    });
    return members.map((m) => ({
      user: toUserRef(m.user),
      role: m.role,
      joinedAt: m.joinedAt.toISOString(),
    }));
  }

  // -------------------------------------------------------------------- Creating

  /** Only people who really belong to this organization may be put into one of its channels. */
  private async requireOrgMembers(organizationId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    const found = await this.prisma.organizationMember.count({
      where: { organizationId, userId: { in: userIds } },
    });
    if (found !== userIds.length) {
      throw new BadRequestException('Everyone you add must be a member of this organization');
    }
  }

  async create(ctx: OrgContext, input: CreateChannelInput, ip?: string): Promise<ChannelDto> {
    const workspace = await this.prisma.workspace.findFirst({
      where: { id: input.workspaceId, organizationId: ctx.organizationId },
      select: { id: true },
    });
    if (!workspace) throw new NotFoundException('Workspace not found');
    if (input.type === 'PUBLIC' && input.memberIds?.length) {
      throw new BadRequestException('People join public channels themselves');
    }
    const others = [...new Set(input.memberIds ?? [])].filter((id) => id !== ctx.userId);
    await this.requireOrgMembers(ctx.organizationId, others);

    const now = new Date();
    let id: string;
    try {
      const channel = await this.prisma.channel.create({
        data: {
          organizationId: ctx.organizationId,
          workspaceId: workspace.id,
          type: input.type,
          name: input.name,
          nameKey: channelNameKey(input.name),
          description: input.description || null,
          createdById: ctx.userId,
          members: {
            create: [
              { userId: ctx.userId, role: 'OWNER', lastReadAt: now },
              ...others.map((userId) => ({ userId, lastReadAt: now })),
            ],
          },
        },
        select: { id: true },
      });
      id = channel.id;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('A channel with this name already exists in the workspace');
      }
      throw error;
    }
    await this.audit.record({
      action: 'channel.created',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'channel',
      targetId: id,
      ip,
      metadata: { type: input.type },
    });
    return this.dtoOf(ctx, id);
  }

  /** Finds or creates the ONE direct message between the caller and another member. */
  async openDirect(ctx: OrgContext, otherUserId: string): Promise<ChannelDto> {
    if (otherUserId === ctx.userId) {
      throw new BadRequestException('Pick someone else to message');
    }
    const other = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: ctx.organizationId, userId: otherUserId } },
      select: { id: true },
    });
    if (!other) throw new NotFoundException('Member not found');

    const dmKey = directMessageKey(ctx.userId, otherUserId);
    const find = () =>
      this.prisma.channel.findUnique({
        where: { organizationId_dmKey: { organizationId: ctx.organizationId, dmKey } },
        select: { id: true },
      });
    let existing = await find();
    if (!existing) {
      try {
        const now = new Date();
        existing = await this.prisma.channel.create({
          data: {
            organizationId: ctx.organizationId,
            type: 'DIRECT',
            dmKey,
            createdById: ctx.userId,
            members: {
              create: [
                { userId: ctx.userId, lastReadAt: now },
                { userId: otherUserId, lastReadAt: now },
              ],
            },
          },
          select: { id: true },
        });
      } catch (error) {
        // Two people started the same conversation at the same moment: the database kept one.
        if (!isUniqueViolation(error)) throw error;
        existing = await find();
        if (!existing) throw error;
      }
    } else {
      // Someone who left the organization and came back resumes the conversation when either
      // person opens it again (their own old two-person history; nobody else is involved).
      await this.prisma.channelMember.createMany({
        data: [
          { channelId: existing.id, userId: ctx.userId, lastReadAt: new Date() },
          { channelId: existing.id, userId: otherUserId, lastReadAt: new Date() },
        ],
        skipDuplicates: true,
      });
    }
    return this.dtoOf(ctx, existing.id);
  }

  // --------------------------------------------------------------------- Changing

  async update(
    ctx: OrgContext,
    channelId: string,
    input: UpdateChannelInput,
    ip?: string,
  ): Promise<ChannelDto> {
    const { row, facts } = await this.load(ctx, channelId);
    if (!canEditChannel(facts)) throw new ForbiddenException('You cannot change this channel');
    try {
      await this.prisma.channel.update({
        where: { id: row.id },
        data: {
          ...(input.name !== undefined
            ? { name: input.name, nameKey: channelNameKey(input.name) }
            : {}),
          ...(input.description !== undefined ? { description: input.description || null } : {}),
        },
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('A channel with this name already exists in the workspace');
      }
      throw error;
    }
    await this.audit.record({
      action: 'channel.updated',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'channel',
      targetId: row.id,
      ip,
    });
    return this.dtoOf(ctx, row.id);
  }

  /** Returns who was in the channel, so their live connections can be dropped at once. */
  async remove(
    ctx: OrgContext,
    channelId: string,
    ip?: string,
  ): Promise<{ type: ChannelType; memberIds: string[] }> {
    const { row, facts } = await this.load(ctx, channelId);
    if (!canDeleteChannel(facts)) throw new ForbiddenException('You cannot delete this channel');
    const members = await this.prisma.channelMember.findMany({
      where: { channelId: row.id },
      select: { userId: true },
    });
    await this.prisma.channel.delete({ where: { id: row.id } }); // messages and members cascade
    await this.audit.record({
      action: 'channel.deleted',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'channel',
      targetId: row.id,
      ip,
      metadata: { type: row.type },
    });
    return { type: row.type, memberIds: members.map((m) => m.userId) };
  }

  async join(ctx: OrgContext, channelId: string): Promise<ChannelDto> {
    const { row, facts } = await this.load(ctx, channelId);
    if (facts.memberRole === null && !canJoin(facts)) {
      throw new ForbiddenException('You cannot join this channel');
    }
    if (facts.memberRole === null) {
      await this.prisma.channelMember.createMany({
        data: [{ channelId: row.id, userId: ctx.userId, lastReadAt: new Date() }],
        skipDuplicates: true,
      });
    }
    return this.dtoOf(ctx, row.id);
  }

  async leave(ctx: OrgContext, channelId: string): Promise<DetachResult> {
    const { row, facts } = await this.load(ctx, channelId);
    if (!canLeave(facts)) throw new ForbiddenException('You cannot leave this conversation');
    const result = await this.detach(row.id, ctx.userId);
    return result ?? { channelId: row.id, type: row.type, deleted: false };
  }

  async addMembers(
    ctx: OrgContext,
    channelId: string,
    input: AddChannelMembersInput,
    ip?: string,
  ): Promise<ChannelMemberDto[]> {
    const { row, facts } = await this.load(ctx, channelId);
    if (!canManageMembers(facts)) {
      throw new ForbiddenException('Only the owner of a private channel can add people');
    }
    const userIds = [...new Set(input.userIds)].filter((id) => id !== ctx.userId);
    await this.requireOrgMembers(ctx.organizationId, userIds);
    await this.prisma.channelMember.createMany({
      data: userIds.map((userId) => ({ channelId: row.id, userId, lastReadAt: new Date() })),
      skipDuplicates: true,
    });
    await this.audit.record({
      action: 'channel.members_added',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'channel',
      targetId: row.id,
      ip,
      metadata: { userIds },
    });
    return this.listMembers(ctx, row.id);
  }

  async removeMember(
    ctx: OrgContext,
    channelId: string,
    userId: string,
    ip?: string,
  ): Promise<DetachResult> {
    const { row, facts } = await this.load(ctx, channelId);
    if (!canManageMembers(facts)) {
      throw new ForbiddenException('Only the owner of a private channel can remove people');
    }
    if (userId === ctx.userId) throw new BadRequestException('Use "Leave" to remove yourself');
    const removed = await this.detach(row.id, userId);
    if (!removed) throw new NotFoundException('Member not found');
    await this.audit.record({
      action: 'channel.member_removed',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'channel',
      targetId: row.id,
      ip,
      metadata: { userId },
    });
    return removed;
  }

  async markRead(ctx: OrgContext, channelId: string): Promise<void> {
    const { row, facts } = await this.load(ctx, channelId);
    if (facts.memberRole === null) throw new ForbiddenException('Join the channel first');
    await this.prisma.channelMember.update({
      where: { channelId_userId: { channelId: row.id, userId: ctx.userId } },
      data: { lastReadAt: new Date() },
    });
  }

  // -------------------------------------------------- Taking someone out of a channel

  /**
   * Removes one person from one channel and keeps the channel in good order: if they were its
   * only owner the longest-standing member becomes owner, and a private channel left with nobody
   * is deleted (nobody could ever open it again). The channel row is locked meanwhile so two
   * people leaving at once cannot leave a channel without an owner. Returns null if the person
   * was not a member.
   */
  async detach(channelId: string, userId: string): Promise<DetachResult | null> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM channels WHERE id = ${channelId}::uuid FOR UPDATE`;
      const gone = await tx.channelMember.deleteMany({ where: { channelId, userId } });
      if (gone.count === 0) return null;

      const channel = await tx.channel.findUnique({
        where: { id: channelId },
        select: { type: true },
      });
      if (!channel) return null;
      if (channel.type === 'DIRECT') return { channelId, type: channel.type, deleted: false };
      const remaining = await tx.channelMember.findMany({
        where: { channelId },
        orderBy: { joinedAt: 'asc' },
        select: { userId: true, role: true },
      });
      let deleted = false;
      if (remaining.length === 0) {
        if (channel.type === 'PRIVATE') {
          await tx.channel.delete({ where: { id: channelId } });
          deleted = true;
        }
      } else if (!remaining.some((m) => m.role === 'OWNER')) {
        await tx.channelMember.update({
          where: { channelId_userId: { channelId, userId: remaining[0]!.userId } },
          data: { role: 'OWNER' },
        });
      }
      return { channelId, type: channel.type, deleted };
    });
  }

  /**
   * Called when someone leaves or is removed from the ORGANIZATION: they lose every channel
   * and conversation there at once, so a later re-invitation never silently restores private
   * access.
   */
  async removeUserFromOrganization(
    organizationId: string,
    userId: string,
  ): Promise<DetachResult[]> {
    const rows = await this.prisma.channelMember.findMany({
      where: { userId, channel: { organizationId } },
      select: { channelId: true },
    });
    const results: DetachResult[] = [];
    for (const { channelId } of rows) {
      const result = await this.detach(channelId, userId);
      if (result) results.push(result);
    }
    return results;
  }

  /**
   * For the live connection: the caller's rights in a channel, from the database right now, or
   * null if they are not in the organization, the channel is not in it, or they may not see it.
   */
  private async liveFacts(
    organizationId: string,
    userId: string,
    channelId: string,
  ): Promise<ChannelFacts | null> {
    const member = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId, userId } },
      select: { role: true },
    });
    if (!member) return null;
    const row = await this.prisma.channel.findFirst({
      where: { id: channelId, organizationId },
      include: channelInclude(userId),
    });
    if (!row) return null;
    const facts: ChannelFacts = {
      type: row.type,
      memberRole: row.members[0]?.role ?? null,
      orgRole: member.role,
    };
    return canSee(facts) ? facts : null;
  }

  /** May this person open this channel's live room? Same rule as reading its history. */
  async canOpen(organizationId: string, userId: string, channelId: string): Promise<boolean> {
    return (await this.liveFacts(organizationId, userId, channelId)) !== null;
  }

  /** May this person show a "typing…" note here? Only people who can post. */
  async canTypeIn(organizationId: string, userId: string, channelId: string): Promise<boolean> {
    const facts = await this.liveFacts(organizationId, userId, channelId);
    return facts !== null && canPost(facts);
  }
}
