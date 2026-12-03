import { Permission, type ChannelDto, type MessageDto } from '@worksync/shared';
import { useMemo } from 'react';
import { toast } from 'sonner';
import { useUser } from '@/features/auth/use-auth';
import { useOrg } from '@/features/organizations/org-context';
import { useMembers } from '@/features/organizations/use-organizations';
import { toastError } from '@/lib/toast-error';
import type { MentionCandidate } from './chat-logic';
import { useChannelMembers, useChatMutations } from './use-chat';

/**
 * What a message view needs besides the messages: who is who, and how to send, edit and delete.
 * Shared by the channel and by a thread.
 */
export function useConversation(channel: ChannelDto) {
  const { org, can } = useOrg();
  const me = useUser().id;
  const { data: orgMembers } = useMembers(org.id);
  const { data: channelMembers } = useChannelMembers(org.id, channel.id);
  const mutations = useChatMutations(org.id);

  const names = useMemo(
    () => new Map((orgMembers ?? []).map((m) => [m.userId, m.name] as const)),
    [orgMembers],
  );
  // Only people in the conversation can be mentioned (the server enforces the same rule).
  const candidates = useMemo<MentionCandidate[]>(
    () =>
      (channelMembers ?? [])
        .filter((m) => m.user.id !== me)
        .map((m) => ({ id: m.user.id, name: m.user.name })),
    [channelMembers, me],
  );

  async function send(body: string, mentions: string[], parentId?: string): Promise<boolean> {
    try {
      await mutations.send.mutateAsync({ channelId: channel.id, body, mentions, parentId });
      return true;
    } catch (error) {
      toastError(error); // the text stays in the box so nothing is lost
      return false;
    }
  }
  async function edit(message: MessageDto, body: string): Promise<boolean> {
    try {
      await mutations.edit.mutateAsync({ channelId: channel.id, messageId: message.id, body });
      return true;
    } catch (error) {
      toastError(error);
      return false;
    }
  }
  async function remove(message: MessageDto): Promise<void> {
    try {
      await mutations.deleteMessage.mutateAsync({ channelId: channel.id, messageId: message.id });
      toast.success('Message deleted');
    } catch (error) {
      toastError(error);
    }
  }

  return {
    me,
    names,
    candidates,
    canModeratePublic: can(Permission.WORKSPACE_MANAGE),
    sending: mutations.send.isPending,
    saving: mutations.edit.isPending || mutations.deleteMessage.isPending,
    send,
    edit,
    remove,
  };
}
