import { Loader2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/utils';
import { NOTIFICATION_TEXT, notificationPath, timeAgo } from './notification-meta';
import { useMarkRead, useNotificationList } from './use-notifications';

/**
 * The list of notifications (used by the bell and the full page). It shows exactly what the
 * server returns: an item the person can no longer open arrives as "unavailable" with no
 * details, and is shown only as a quiet line.
 */
export function NotificationList({
  orgId,
  basePath,
  unreadOnly = false,
  onNavigate,
}: {
  orgId: string;
  basePath: string;
  unreadOnly?: boolean;
  onNavigate?: () => void;
}) {
  const list = useNotificationList(orgId, unreadOnly);
  const markRead = useMarkRead(orgId);

  if (list.isPending) {
    return (
      <p role="status" className="text-muted-foreground flex items-center gap-2 p-4 text-sm">
        <Loader2 className="size-4 animate-spin" /> Loading notifications…
      </p>
    );
  }
  if (list.isError) {
    const forbidden = list.error instanceof ApiError && list.error.status === 403;
    return (
      <div role="alert" className="space-y-2 p-4 text-sm">
        <p>
          {forbidden
            ? 'You do not have access to notifications in this organization.'
            : 'Notifications could not be loaded.'}
        </p>
        {!forbidden && (
          <Button size="sm" variant="outline" onClick={() => void list.refetch()}>
            Try again
          </Button>
        )}
      </div>
    );
  }

  const items = list.data.pages.flatMap((p) => p.notifications);
  if (items.length === 0) {
    return (
      <p className="text-muted-foreground p-4 text-sm">
        {unreadOnly ? 'You have no unread notifications.' : 'You have no notifications yet.'}
      </p>
    );
  }

  return (
    <div>
      <ul className="divide-y">
        {items.map((n) => {
          const unread = n.readAt === null;
          if (!n.available) {
            return (
              <li
                key={n.id}
                data-testid="notification-unavailable"
                className="text-muted-foreground px-4 py-3 text-sm italic"
              >
                This notification is no longer available.
              </li>
            );
          }
          return (
            <li key={n.id} data-unread={unread}>
              <Link
                to={notificationPath(basePath, n)}
                onClick={() => {
                  if (unread) markRead.mutate(n.id);
                  onNavigate?.();
                }}
                className={cn(
                  'hover:bg-muted flex items-start gap-3 px-4 py-3 text-sm',
                  unread && 'bg-accent/30',
                )}
              >
                <span
                  aria-label={unread ? 'Unread' : 'Read'}
                  className={cn(
                    'mt-1.5 size-2 shrink-0 rounded-full',
                    unread ? 'bg-primary' : 'bg-transparent',
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className={cn('block', unread && 'font-medium')}>
                    {NOTIFICATION_TEXT[n.type].title}
                  </span>
                  <span className="text-muted-foreground block text-xs">
                    {timeAgo(n.createdAt)}
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      {list.hasNextPage && (
        <div className="p-3 text-center">
          <Button
            size="sm"
            variant="outline"
            disabled={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      )}
    </div>
  );
}
