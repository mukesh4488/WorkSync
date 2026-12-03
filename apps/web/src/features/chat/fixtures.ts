import type { ChannelDto, MessageDto } from '@worksync/shared';

export const channel = (over: Partial<ChannelDto> = {}): ChannelDto => ({
  id: 'c1',
  type: 'PUBLIC',
  name: 'general',
  description: null,
  workspaceId: 'w1',
  directUser: null,
  isMember: true,
  role: 'MEMBER',
  memberCount: 3,
  unreadCount: 0,
  lastMessageAt: null,
  canPost: true,
  canManage: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

export const message = (over: Partial<MessageDto> = {}): MessageDto => ({
  id: 'm1',
  channelId: 'c1',
  parentId: null,
  author: { id: 'u1', name: 'Ann', avatarUrl: null, email: 'ann@example.com' },
  body: 'hello',
  deleted: false,
  mentions: [],
  editedAt: null,
  createdAt: '2026-01-01T10:00:00.000Z',
  replyCount: 0,
  lastReplyAt: null,
  ...over,
});
