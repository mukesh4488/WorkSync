import type { ChannelDto, MessageDto } from '@worksync/shared';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { useOrg } from '@/features/organizations/org-context';
import { Composer } from './composer';
import { flattenMessages } from './chat-logic';
import { useChatLive } from './chat-live-context';
import { MessageItem } from './message-item';
import { MessageList } from './message-list';
import { useThread } from './use-chat';
import { useConversation } from './use-conversation';

/** The replies under one message, in a side panel. Threads are one level deep. */
export function ThreadPanel({
  channel,
  parent,
  onClose,
}: {
  channel: ChannelDto;
  parent: MessageDto | null;
  onClose: () => void;
}) {
  const { org } = useOrg();
  const conversation = useConversation(channel);
  const live = useChatLive();
  const thread = useThread(org.id, channel.id, parent?.id ?? null);
  const replies = flattenMessages(thread.data);

  return (
    <Sheet open={parent !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 sm:max-w-md">
        <SheetHeader className="border-b">
          <SheetTitle>Thread</SheetTitle>
          <SheetDescription>Replies to {parent?.author.name ?? 'a message'}</SheetDescription>
        </SheetHeader>
        {parent && (
          <>
            <ul className="border-b px-2 py-2" aria-label="Original message">
              <MessageItem
                message={parent}
                showHeader
                channel={channel}
                meId={conversation.me}
                canModeratePublic={conversation.canModeratePublic}
                mentionNames={parent.mentions
                  .map((id) => conversation.names.get(id))
                  .filter((n): n is string => !!n)}
                saving={conversation.saving}
                onEdit={conversation.edit}
                onDelete={conversation.remove}
              />
            </ul>
            <MessageList
              messages={replies}
              channel={channel}
              meId={conversation.me}
              canModeratePublic={conversation.canModeratePublic}
              names={conversation.names}
              onlineIds={live.online}
              loading={thread.isPending}
              hasEarlier={thread.hasNextPage}
              loadingEarlier={thread.isFetchingNextPage}
              saving={conversation.saving}
              emptyText="No replies yet."
              onLoadEarlier={() => void thread.fetchNextPage()}
              onEdit={conversation.edit}
              onDelete={conversation.remove}
            />
            <div className="border-t p-3">
              {channel.canPost && !parent.deleted ? (
                <Composer
                  key={parent.id}
                  label="Reply in thread"
                  placeholder="Reply…"
                  candidates={conversation.candidates}
                  pending={conversation.sending}
                  autoFocus
                  onTyping={() => live.sendTyping(channel.id)}
                  onSend={(body, mentions) => conversation.send(body, mentions, parent.id)}
                />
              ) : (
                <p className="text-muted-foreground text-sm">
                  {parent.deleted
                    ? 'The original message was deleted, so there can be no new replies.'
                    : 'You cannot reply here.'}
                </p>
              )}
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
