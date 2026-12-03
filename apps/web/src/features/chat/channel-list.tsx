import type { ChannelDto } from '@worksync/shared';
import { Compass, Hash, Lock, Plus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { channelTitle, sortConversations } from './chat-logic';
import { UserAvatar } from './user-avatar';

function Row({
  channel,
  to,
  active,
  online,
}: {
  channel: ChannelDto;
  to: string;
  active: boolean;
  online?: boolean;
}) {
  const unread = channel.unreadCount;
  const title = channelTitle(channel);
  return (
    <li>
      <Link
        to={to}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'hover:bg-accent flex items-center gap-2 rounded-md px-2 py-1.5 text-sm',
          active && 'bg-accent font-medium',
          unread > 0 && !active && 'font-semibold',
        )}
      >
        {channel.type === 'DIRECT' && channel.directUser ? (
          <UserAvatar name={channel.directUser.name} online={online} size="sm" />
        ) : channel.type === 'PRIVATE' ? (
          <Lock className="text-muted-foreground size-4 shrink-0" aria-label="Private" />
        ) : (
          <Hash className="text-muted-foreground size-4 shrink-0" aria-hidden />
        )}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {unread > 0 && (
          <Badge aria-label={`${unread} unread`} className="h-5 min-w-5 justify-center px-1.5">
            {unread > 99 ? '99+' : unread}
          </Badge>
        )}
      </Link>
    </li>
  );
}

/** Left column: your channels and direct messages, with unread numbers. */
export function ChannelList({
  channels,
  loading,
  activeId,
  basePath,
  onlineIds,
  canCreate,
  onNewChannel,
  onNewDirect,
  onBrowse,
}: {
  channels: ChannelDto[] | undefined;
  loading: boolean;
  activeId: string | undefined;
  basePath: string;
  onlineIds: ReadonlySet<string>;
  canCreate: boolean;
  onNewChannel: () => void;
  onNewDirect: () => void;
  onBrowse: () => void;
}) {
  const { channels: named, directs } = sortConversations(channels ?? []);
  const href = (id: string) => `${basePath}/messages/${id}`;

  return (
    <nav aria-label="Conversations" className="flex h-full flex-col gap-4 overflow-y-auto p-3">
      <section aria-label="Channels">
        <div className="mb-1 flex items-center justify-between px-2">
          <h2 className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
            Channels
          </h2>
          {canCreate && (
            <Button variant="ghost" size="icon-xs" aria-label="New channel" onClick={onNewChannel}>
              <Plus aria-hidden />
            </Button>
          )}
        </div>
        {loading ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <ul>
            {named.map((c) => (
              <Row key={c.id} channel={c} to={href(c.id)} active={c.id === activeId} />
            ))}
            {named.length === 0 && (
              <li className="text-muted-foreground px-2 py-1 text-xs">No channels yet.</li>
            )}
          </ul>
        )}
        <Button variant="ghost" size="sm" className="mt-1 w-full justify-start" onClick={onBrowse}>
          <Compass aria-hidden />
          Browse channels
        </Button>
      </section>

      <section aria-label="Direct messages">
        <div className="mb-1 flex items-center justify-between px-2">
          <h2 className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
            Direct messages
          </h2>
          {canCreate && (
            <Button variant="ghost" size="icon-xs" aria-label="New message" onClick={onNewDirect}>
              <Plus aria-hidden />
            </Button>
          )}
        </div>
        {!loading && (
          <ul>
            {directs.map((c) => (
              <Row
                key={c.id}
                channel={c}
                to={href(c.id)}
                active={c.id === activeId}
                online={c.directUser ? onlineIds.has(c.directUser.id) : undefined}
              />
            ))}
            {directs.length === 0 && (
              <li className="text-muted-foreground px-2 py-1 text-xs">No conversations yet.</li>
            )}
          </ul>
        )}
      </section>
    </nav>
  );
}
