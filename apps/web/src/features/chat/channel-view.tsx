import { Permission, type ChannelDto, type MessageDto } from '@worksync/shared';
import { Hash, Info, Lock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useOrg } from '@/features/organizations/org-context';
import { toastError } from '@/lib/toast-error';
import { channelTitle, flattenMessages } from './chat-logic';
import { ChannelDetailsDialog } from './channel-details-dialog';
import { Composer } from './composer';
import { useChatLive } from './chat-live-context';
import { MessageList } from './message-list';
import { ThreadPanel } from './thread-panel';
import { TypingIndicator } from './typing-indicator';
import { useChatMutations, useMessages } from './use-chat';
import { useConversation } from './use-conversation';
import { UserAvatar } from './user-avatar';

/** One conversation: header, history, typing note and the box to write in. */
export function ChannelView({ channel }: { channel: ChannelDto }) {
  const { org, can } = useOrg();
  const live = useChatLive();
  const conversation = useConversation(channel);
  const messagesQuery = useMessages(org.id, channel.id);
  const { join, markRead } = useChatMutations(org.id);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [threadId, setThreadId] = useState<string | null>(null);

  const messages = flattenMessages(messagesQuery.data);
  const thread = messages.find((m) => m.id === threadId) ?? null;

  // Opening a conversation you belong to marks it read.
  const { mutate: markChannelRead } = markRead;
  const isMember = channel.isMember;
  useEffect(() => {
    if (isMember) markChannelRead(channel.id);
  }, [channel.id, isMember, markChannelRead]);

  const title = channelTitle(channel);
  const dmOnline = channel.directUser ? live.online.has(channel.directUser.id) : undefined;

  return (
    <section aria-label={title} className="flex h-full min-w-0 flex-1 flex-col">
      <header className="flex items-center gap-3 border-b px-4 py-3">
        {channel.type === 'DIRECT' && channel.directUser ? (
          <UserAvatar name={channel.directUser.name} online={dmOnline} />
        ) : channel.type === 'PRIVATE' ? (
          <Lock className="text-muted-foreground size-4" aria-label="Private channel" />
        ) : (
          <Hash className="text-muted-foreground size-4" aria-label="Public channel" />
        )}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold">{title}</h2>
          {channel.description && (
            <p className="text-muted-foreground truncate text-xs">{channel.description}</p>
          )}
        </div>
        <Button variant="ghost" size="sm" onClick={() => setDetailsOpen(true)}>
          <Info aria-hidden />
          {channel.type === 'DIRECT' ? 'About' : `${channel.memberCount} members`}
        </Button>
      </header>

      <MessageList
        messages={messages}
        channel={channel}
        meId={conversation.me}
        canModeratePublic={conversation.canModeratePublic}
        names={conversation.names}
        onlineIds={live.online}
        loading={messagesQuery.isPending}
        hasEarlier={messagesQuery.hasNextPage}
        loadingEarlier={messagesQuery.isFetchingNextPage}
        saving={conversation.saving}
        emptyText="No messages yet. Say hello!"
        onLoadEarlier={() => void messagesQuery.fetchNextPage()}
        onOpenThread={(m: MessageDto) => setThreadId(m.id)}
        onEdit={conversation.edit}
        onDelete={conversation.remove}
      />

      <TypingIndicator channelId={channel.id} />
      <footer className="border-t p-3">
        {channel.canPost ? (
          <Composer
            key={channel.id}
            label={`Message ${title}`}
            placeholder={`Message ${channel.type === 'DIRECT' ? title : `#${title}`}`}
            candidates={conversation.candidates}
            pending={conversation.sending}
            autoFocus
            onTyping={() => live.sendTyping(channel.id)}
            onSend={(body, mentions) => conversation.send(body, mentions)}
          />
        ) : !channel.isMember && channel.type === 'PUBLIC' && can(Permission.CONTENT_WRITE) ? (
          <div className="flex items-center justify-between gap-3">
            <p className="text-muted-foreground text-sm">
              You are reading <strong>#{title}</strong> without being a member.
            </p>
            <Button
              size="sm"
              disabled={join.isPending}
              onClick={() => join.mutate(channel.id, { onError: toastError })}
            >
              Join channel
            </Button>
          </div>
        ) : (
          <p className="text-muted-foreground text-sm">
            You have read-only access, so you cannot post here.
          </p>
        )}
      </footer>

      <ThreadPanel channel={channel} parent={thread} onClose={() => setThreadId(null)} />
      <ChannelDetailsDialog
        key={channel.id}
        channel={channel}
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
      />
    </section>
  );
}
