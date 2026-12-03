import { z } from 'zod';
import type { UserRef } from './projects';

// ----------------------------------------------------------------- Limits

export const CHANNEL_NAME_MAX = 60;
export const CHANNEL_DESCRIPTION_MAX = 250;
export const MESSAGE_BODY_MAX = 4000;
export const MESSAGE_MENTIONS_MAX = 20;
export const MESSAGES_PAGE_DEFAULT = 50;
export const MESSAGES_PAGE_MAX = 100;
export const CHANNEL_MEMBERS_ADD_MAX = 50;
/** How long a "is typing…" note is shown after the last typing signal. */
export const TYPING_VISIBLE_MS = 5_000;
/** How often one connection may announce typing in one channel. */
export const TYPING_MIN_INTERVAL_MS = 2_000;

export const CHANNEL_TYPES = ['PUBLIC', 'PRIVATE', 'DIRECT'] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];
export type ChannelMemberRole = 'OWNER' | 'MEMBER';

// ---------------------------------------------------------------- Helpers

/** Comparison form of a channel name: two names that differ only in case or spacing are the same. */
export function channelNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The key that makes "one direct message per pair" a database rule: the two ids, sorted. */
export function directMessageKey(userA: string, userB: string): string {
  return [userA, userB].sort().join(':');
}

// --------------------------------------------------------------- Requests

export const channelNameSchema = z
  .string()
  .trim()
  .min(1, 'Give the channel a name')
  .max(CHANNEL_NAME_MAX, `At most ${CHANNEL_NAME_MAX} characters`)
  .regex(
    /^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u,
    'Use letters, numbers, spaces, dots, dashes and underscores',
  );

const descriptionSchema = z.string().trim().max(CHANNEL_DESCRIPTION_MAX);

export const createChannelSchema = z.object({
  workspaceId: z.uuid(),
  type: z.enum(['PUBLIC', 'PRIVATE']),
  name: channelNameSchema,
  description: descriptionSchema.optional(),
  /** People to add right away (private channels; public channels are joined by oneself). */
  memberIds: z.array(z.uuid()).max(CHANNEL_MEMBERS_ADD_MAX).optional(),
});
export type CreateChannelInput = z.infer<typeof createChannelSchema>;

export const updateChannelSchema = z
  .object({
    name: channelNameSchema.optional(),
    description: descriptionSchema.nullable().optional(),
  })
  .refine((v) => v.name !== undefined || v.description !== undefined, 'Nothing to change');
export type UpdateChannelInput = z.infer<typeof updateChannelSchema>;

export const addChannelMembersSchema = z.object({
  userIds: z.array(z.uuid()).min(1).max(CHANNEL_MEMBERS_ADD_MAX),
});
export type AddChannelMembersInput = z.infer<typeof addChannelMembersSchema>;

export const createDirectMessageSchema = z.object({ userId: z.uuid() });
export type CreateDirectMessageInput = z.infer<typeof createDirectMessageSchema>;

export const listChannelsQuerySchema = z.object({
  /** `mine`: public channels I joined, my private channels and direct messages. `browse`: public channels I have not joined. */
  scope: z.enum(['mine', 'browse']).default('mine'),
});
export type ListChannelsQuery = z.infer<typeof listChannelsQuerySchema>;

export const messageBodySchema = z
  .string()
  .max(MESSAGE_BODY_MAX, `At most ${MESSAGE_BODY_MAX} characters`)
  .refine((v) => v.trim().length > 0, 'Write a message first')
  .transform((v) => v.trim());

export const sendMessageSchema = z.object({
  body: messageBodySchema,
  /** Makes this a reply in that message's thread. */
  parentId: z.uuid().optional(),
  mentions: z.array(z.uuid()).max(MESSAGE_MENTIONS_MAX).optional(),
});
export type SendMessageInput = z.infer<typeof sendMessageSchema>;

export const editMessageSchema = z.object({
  body: messageBodySchema,
  mentions: z.array(z.uuid()).max(MESSAGE_MENTIONS_MAX).optional(),
});
export type EditMessageInput = z.infer<typeof editMessageSchema>;

export const listMessagesQuerySchema = z.object({
  /** Cursor: the id of the oldest message already shown. Returns the page just before it. */
  before: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(MESSAGES_PAGE_MAX).default(MESSAGES_PAGE_DEFAULT),
  /** Lists the replies of this top-level message instead of the channel's messages. */
  parentId: z.uuid().optional(),
});
export type ListMessagesQuery = z.infer<typeof listMessagesQuerySchema>;

// -------------------------------------------------------------- Responses

export interface ChannelDto {
  id: string;
  type: ChannelType;
  /** Null for direct messages: show `directUser` instead. */
  name: string | null;
  description: string | null;
  workspaceId: string | null;
  /** The other person in a direct message. */
  directUser: UserRef | null;
  /** Is the caller a member (public channels can be read without being a member). */
  isMember: boolean;
  role: ChannelMemberRole | null;
  memberCount: number;
  /** Messages (and replies) by others since the caller last read this channel. Members only. */
  unreadCount: number;
  lastMessageAt: string | null;
  /** The caller may post here right now. */
  canPost: boolean;
  /** The caller may rename, delete or (private channels) manage members. */
  canManage: boolean;
  createdAt: string;
}

export interface ChannelMemberDto {
  user: UserRef;
  role: ChannelMemberRole;
  joinedAt: string;
}

export interface MessageDto {
  id: string;
  channelId: string;
  parentId: string | null;
  author: UserRef;
  /** Empty when the message was deleted. */
  body: string;
  deleted: boolean;
  /** The people mentioned (only members of the channel are ever stored). */
  mentions: string[];
  editedAt: string | null;
  createdAt: string;
  /** Top-level messages only. */
  replyCount: number;
  lastReplyAt: string | null;
}

export interface MessagePage {
  /** Oldest first within the page. */
  messages: MessageDto[];
  /** Pass as `before` to get the next older page; null when there is nothing older. */
  nextCursor: string | null;
}

// ------------------------------------------------- Live connection (ADR-027)

/** Browser -> server (each answers with an acknowledgement) */
export const RT_CHAT_JOIN = 'chat:join';
export const RT_CHAT_LEAVE = 'chat:leave';
/** Browser -> server: "I am typing here". Server -> browser: "this person is typing here". */
export const RT_CHAT_TYPING = 'chat:typing';
/** Server -> browser */
export const RT_CHAT_MESSAGE = 'chat:message';
export const RT_CHAT_CHANNELS = 'chat:channels';
export const RT_CHAT_ONLINE = 'chat:online';
export const RT_CHAT_EVICTED = 'chat:evicted';

export const chatJoinPayload = z.object({ organizationId: z.uuid(), channelId: z.uuid() });
export const chatLeavePayload = z.object({ channelId: z.uuid() });
export const chatTypingPayload = z.object({ channelId: z.uuid() });

export type ChatMessageEvent =
  | { type: 'created' | 'updated'; message: MessageDto }
  | { type: 'deleted'; channelId: string; messageId: string; parentId: string | null };

export interface ChatTypingEvent {
  channelId: string;
  userId: string;
  name: string;
}

/** Ids only: the list of channels (or one channel's details) changed; re-read it through the REST API. */
export interface ChatChannelsEvent {
  organizationId: string;
  channelId: string | null;
}

export interface ChatOnlineEvent {
  organizationId: string;
  userIds: string[];
}

/** You can no longer see this channel (or, with channelId null, anything in this organization). */
export interface ChatEvictedEvent {
  organizationId: string;
  channelId: string | null;
}
