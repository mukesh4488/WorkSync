import type {
  AddChannelMembersInput,
  ChannelDto,
  ChannelMemberDto,
  CreateChannelInput,
  EditMessageInput,
  ListChannelsQuery,
  MessageDto,
  MessagePage,
  SendMessageInput,
  UpdateChannelInput,
} from '@worksync/shared';
import { api } from '@/lib/api';
import { toQuery } from '@/features/projects/projects-api';

const base = (orgId: string) => `/organizations/${orgId}`;
const channelUrl = (orgId: string, channelId: string) => `${base(orgId)}/channels/${channelId}`;

/** Every backend call for channels, direct messages and messages. */
export const chatApi = {
  channels: async (orgId: string, scope: ListChannelsQuery['scope']) =>
    (await api.get<{ channels: ChannelDto[] }>(`${base(orgId)}/channels${toQuery({ scope })}`))
      .channels,
  channel: async (orgId: string, channelId: string) =>
    (await api.get<{ channel: ChannelDto }>(channelUrl(orgId, channelId))).channel,
  members: async (orgId: string, channelId: string) =>
    (await api.get<{ members: ChannelMemberDto[] }>(`${channelUrl(orgId, channelId)}/members`))
      .members,
  create: async (orgId: string, input: CreateChannelInput) =>
    (await api.post<{ channel: ChannelDto }>(`${base(orgId)}/channels`, input)).channel,
  openDirect: async (orgId: string, userId: string) =>
    (await api.post<{ channel: ChannelDto }>(`${base(orgId)}/direct-messages`, { userId })).channel,
  update: async (orgId: string, channelId: string, input: UpdateChannelInput) =>
    (await api.patch<{ channel: ChannelDto }>(channelUrl(orgId, channelId), input)).channel,
  remove: (orgId: string, channelId: string) => api.delete<void>(channelUrl(orgId, channelId)),
  join: async (orgId: string, channelId: string) =>
    (await api.post<{ channel: ChannelDto }>(`${channelUrl(orgId, channelId)}/join`)).channel,
  leave: (orgId: string, channelId: string) =>
    api.post<void>(`${channelUrl(orgId, channelId)}/leave`),
  addMembers: async (orgId: string, channelId: string, input: AddChannelMembersInput) =>
    (
      await api.post<{ members: ChannelMemberDto[] }>(
        `${channelUrl(orgId, channelId)}/members`,
        input,
      )
    ).members,
  removeMember: (orgId: string, channelId: string, userId: string) =>
    api.delete<void>(`${channelUrl(orgId, channelId)}/members/${userId}`),
  markRead: (orgId: string, channelId: string) =>
    api.post<void>(`${channelUrl(orgId, channelId)}/read`),

  messages: (orgId: string, channelId: string, query: { before?: string; parentId?: string }) =>
    api.get<MessagePage>(`${channelUrl(orgId, channelId)}/messages${toQuery(query)}`),
  send: async (orgId: string, channelId: string, input: SendMessageInput) =>
    (await api.post<{ message: MessageDto }>(`${channelUrl(orgId, channelId)}/messages`, input))
      .message,
  edit: async (orgId: string, channelId: string, messageId: string, input: EditMessageInput) =>
    (
      await api.patch<{ message: MessageDto }>(
        `${channelUrl(orgId, channelId)}/messages/${messageId}`,
        input,
      )
    ).message,
  deleteMessage: (orgId: string, channelId: string, messageId: string) =>
    api.delete<void>(`${channelUrl(orgId, channelId)}/messages/${messageId}`),
};
