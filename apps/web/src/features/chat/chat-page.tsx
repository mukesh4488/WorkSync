import { Permission } from '@worksync/shared';
import { ArrowLeft, MessageSquare } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { BrowseChannelsDialog } from './browse-channels-dialog';
import { ChannelList } from './channel-list';
import { ChannelView } from './channel-view';
import { ChatLiveProvider } from './chat-live-provider';
import { useChatLive } from './chat-live-context';
import { NewChannelDialog } from './new-channel-dialog';
import { NewDirectDialog } from './new-direct-dialog';
import { useChannel, useChannels } from './use-chat';

function Placeholder({ title, text }: { title: string; text: string }) {
  return (
    <div className="text-muted-foreground flex h-full flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <MessageSquare className="size-8" aria-hidden />
      <p className="text-foreground font-medium">{title}</p>
      <p className="max-w-sm text-sm">{text}</p>
    </div>
  );
}

function ActiveConversation({ channelId }: { channelId: string }) {
  const { org, basePath } = useOrg();
  const { data: channel, isPending, isError } = useChannel(org.id, channelId);

  if (isPending) return <Skeleton className="m-4 h-24 flex-1" />;
  if (isError || !channel) {
    // The server answers 404 for anything you may not see, so we cannot tell "deleted" from "private".
    return (
      <div className="flex flex-1 flex-col">
        <Placeholder
          title="This conversation is not available"
          text="It may have been deleted, or you may no longer have access to it."
        />
        <div className="pb-6 text-center">
          <Button asChild variant="outline" size="sm">
            <Link to={`${basePath}/messages`}>Back to messages</Link>
          </Button>
        </div>
      </div>
    );
  }
  return <ChannelView key={channel.id} channel={channel} />;
}

function ChatLayout({ activeId }: { activeId: string | undefined }) {
  const { org, basePath, can } = useOrg();
  const { online } = useChatLive();
  const mine = useChannels(org.id, 'mine');
  const [newChannel, setNewChannel] = useState(false);
  const [newDirect, setNewDirect] = useState(false);
  const [browse, setBrowse] = useState(false);
  const canCreate = can(Permission.CONTENT_WRITE);

  return (
    <div className="bg-card flex h-[calc(100vh-8rem)] min-h-96 overflow-hidden rounded-lg border">
      <div className={`${activeId ? 'hidden md:block' : 'block'} w-full shrink-0 border-r md:w-72`}>
        <ChannelList
          channels={mine.data}
          loading={mine.isPending}
          activeId={activeId}
          basePath={basePath}
          onlineIds={online}
          canCreate={canCreate}
          onNewChannel={() => setNewChannel(true)}
          onNewDirect={() => setNewDirect(true)}
          onBrowse={() => setBrowse(true)}
        />
      </div>
      <div className={`${activeId ? 'flex' : 'hidden md:flex'} min-w-0 flex-1 flex-col`}>
        {activeId ? (
          <>
            <div className="border-b p-1 md:hidden">
              <Button asChild variant="ghost" size="sm">
                <Link to={`${basePath}/messages`}>
                  <ArrowLeft aria-hidden />
                  All conversations
                </Link>
              </Button>
            </div>
            <ActiveConversation channelId={activeId} />
          </>
        ) : (
          <Placeholder
            title="Pick a conversation"
            text="Choose a channel or a person on the left, or start something new."
          />
        )}
      </div>
      {newChannel && <NewChannelDialog open onOpenChange={setNewChannel} />}
      {newDirect && <NewDirectDialog open onOpenChange={setNewDirect} />}
      {browse && <BrowseChannelsDialog open onOpenChange={setBrowse} />}
    </div>
  );
}

/** The Messages screen: conversations on the left, the open one on the right. */
export function ChatPage() {
  const { org, basePath } = useOrg();
  const { channelId } = useParams<{ channelId: string }>();
  const navigate = useNavigate();
  const mine = useChannels(org.id, 'mine');
  const roomIds = useMemo(() => (mine.data ?? []).map((c) => c.id), [mine.data]);

  return (
    <ChatLiveProvider
      orgId={org.id}
      roomIds={roomIds}
      activeChannelId={channelId ?? null}
      onEvicted={(evictedId) => {
        // Only react if the conversation on screen is the one that went away.
        if (evictedId === null || evictedId === channelId) {
          toast.info('You no longer have access to that conversation');
          void navigate(`${basePath}/messages`, { replace: true });
        }
      }}
    >
      <ChatLayout activeId={channelId} />
    </ChatLiveProvider>
  );
}
