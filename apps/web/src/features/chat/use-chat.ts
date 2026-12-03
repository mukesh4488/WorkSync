import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import type {
  AddChannelMembersInput,
  ChannelDto,
  CreateChannelInput,
  EditMessageInput,
  ListChannelsQuery,
  SendMessageInput,
  UpdateChannelInput,
} from '@worksync/shared';
import { chatApi } from './chat-api';

/** Under ['orgs', orgId, …] so "refresh everything" and the reconnect catch-up reach chat too. */
export const ck = {
  all: (orgId: string) => ['orgs', orgId, 'chat'] as const,
  channels: (orgId: string, scope: ListChannelsQuery['scope']) =>
    ['orgs', orgId, 'chat', 'channels', scope] as const,
  channel: (orgId: string, channelId: string) =>
    ['orgs', orgId, 'chat', 'channel', channelId] as const,
  members: (orgId: string, channelId: string) =>
    ['orgs', orgId, 'chat', 'members', channelId] as const,
  messages: (orgId: string, channelId: string) =>
    ['orgs', orgId, 'chat', 'messages', channelId] as const,
  thread: (orgId: string, channelId: string, parentId: string) =>
    ['orgs', orgId, 'chat', 'thread', channelId, parentId] as const,
};

export const refreshChannelLists = (qc: QueryClient, orgId: string) =>
  Promise.all([
    qc.invalidateQueries({ queryKey: ['orgs', orgId, 'chat', 'channels'] }),
    qc.invalidateQueries({ queryKey: ['orgs', orgId, 'chat', 'channel'] }),
  ]);

export function useChannels(orgId: string, scope: ListChannelsQuery['scope'], enabled = true) {
  return useQuery({
    queryKey: ck.channels(orgId, scope),
    queryFn: () => chatApi.channels(orgId, scope),
    enabled,
  });
}

export function useChannel(orgId: string, channelId: string | undefined) {
  return useQuery({
    queryKey: ck.channel(orgId, channelId ?? ''),
    queryFn: () => chatApi.channel(orgId, channelId!),
    enabled: !!channelId,
    retry: false, // "not found" is an answer, not a glitch
  });
}

export function useChannelMembers(orgId: string, channelId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ck.members(orgId, channelId ?? ''),
    queryFn: () => chatApi.members(orgId, channelId!),
    enabled: enabled && !!channelId,
  });
}

/** History, newest page first; "load earlier" fetches the next older page. */
export function useMessages(orgId: string, channelId: string | undefined) {
  return useInfiniteQuery({
    queryKey: ck.messages(orgId, channelId ?? ''),
    queryFn: ({ pageParam }) => chatApi.messages(orgId, channelId!, { before: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!channelId,
    retry: false,
  });
}

export function useThread(orgId: string, channelId: string, parentId: string | null) {
  return useInfiniteQuery({
    queryKey: ck.thread(orgId, channelId, parentId ?? ''),
    queryFn: ({ pageParam }) =>
      chatApi.messages(orgId, channelId, { before: pageParam, parentId: parentId! }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!parentId,
    retry: false,
  });
}

export function useChatMutations(orgId: string) {
  const qc = useQueryClient();
  const lists = () => refreshChannelLists(qc, orgId);
  const reload = (channelId: string) =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ck.messages(orgId, channelId) }),
      qc.invalidateQueries({ queryKey: ['orgs', orgId, 'chat', 'thread', channelId] }),
    ]);
  return {
    createChannel: useMutation({
      mutationFn: (input: CreateChannelInput) => chatApi.create(orgId, input),
      onSuccess: lists,
    }),
    openDirect: useMutation({
      mutationFn: (userId: string) => chatApi.openDirect(orgId, userId),
      onSuccess: lists,
    }),
    updateChannel: useMutation({
      mutationFn: ({ id, ...input }: { id: string } & UpdateChannelInput) =>
        chatApi.update(orgId, id, input),
      onSuccess: lists,
    }),
    removeChannel: useMutation({
      mutationFn: (id: string) => chatApi.remove(orgId, id),
      onSuccess: lists,
    }),
    join: useMutation({
      mutationFn: (id: string) => chatApi.join(orgId, id),
      onSuccess: lists,
    }),
    leave: useMutation({
      mutationFn: (id: string) => chatApi.leave(orgId, id),
      onSuccess: lists,
    }),
    addMembers: useMutation({
      mutationFn: ({ id, ...input }: { id: string } & AddChannelMembersInput) =>
        chatApi.addMembers(orgId, id, input),
      onSuccess: (_members, vars) =>
        Promise.all([lists(), qc.invalidateQueries({ queryKey: ck.members(orgId, vars.id) })]),
    }),
    removeMember: useMutation({
      mutationFn: ({ id, userId }: { id: string; userId: string }) =>
        chatApi.removeMember(orgId, id, userId),
      onSuccess: (_void, vars) =>
        Promise.all([lists(), qc.invalidateQueries({ queryKey: ck.members(orgId, vars.id) })]),
    }),
    /** Zeroes the badge at once; the server is told in the background. */
    markRead: useMutation({
      mutationFn: (id: string) => chatApi.markRead(orgId, id),
      onMutate: (id) => {
        for (const scope of ['mine', 'browse'] as const) {
          qc.setQueryData<ChannelDto[]>(ck.channels(orgId, scope), (list) =>
            list?.map((c) => (c.id === id && c.unreadCount > 0 ? { ...c, unreadCount: 0 } : c)),
          );
        }
      },
    }),
    send: useMutation({
      mutationFn: ({ channelId, ...input }: { channelId: string } & SendMessageInput) =>
        chatApi.send(orgId, channelId, input),
      // The live event normally shows it already; reloading makes sure it appears even if the
      // live connection is down, and always converges to what the server stored.
      onSuccess: (_message, vars) => reload(vars.channelId),
    }),
    edit: useMutation({
      mutationFn: ({
        channelId,
        messageId,
        ...input
      }: { channelId: string; messageId: string } & EditMessageInput) =>
        chatApi.edit(orgId, channelId, messageId, input),
      onSuccess: (_m, vars) => reload(vars.channelId),
    }),
    deleteMessage: useMutation({
      mutationFn: ({ channelId, messageId }: { channelId: string; messageId: string }) =>
        chatApi.deleteMessage(orgId, channelId, messageId),
      onSuccess: (_v, vars) => reload(vars.channelId),
    }),
  };
}
