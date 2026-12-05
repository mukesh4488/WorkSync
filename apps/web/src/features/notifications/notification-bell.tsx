import { Bell } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { NotificationList } from './notification-list';
import { badgeText } from './notification-meta';
import { useMarkAllRead, useUnreadCount } from './use-notifications';

/** The bell in the header: the unread count (from REST) and a short list of the newest items. */
export function NotificationBell({ orgId, basePath }: { orgId: string; basePath: string }) {
  const [open, setOpen] = useState(false);
  const unread = useUnreadCount(orgId);
  const markAll = useMarkAllRead(orgId);
  const count = unread.data?.count ?? 0;
  const label =
    count > 0
      ? `Notifications, ${badgeText(count, unread.data?.capped ?? false)} unread`
      : 'Notifications';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" className="relative" aria-label={label}>
          <Bell />
          {count > 0 && (
            <span
              data-testid="unread-badge"
              className="bg-primary text-primary-foreground absolute -top-0.5 -right-0.5 min-w-4 rounded-full px-1 text-[10px] leading-4 font-semibold"
            >
              {badgeText(count, unread.data?.capped ?? false)}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 max-w-[calc(100vw-2rem)] p-0">
        <div className="flex items-center justify-between border-b px-4 py-2">
          <h2 className="text-sm font-semibold">Notifications</h2>
          <Button
            size="sm"
            variant="ghost"
            disabled={count === 0 || markAll.isPending}
            onClick={() => markAll.mutate()}
          >
            Mark all as read
          </Button>
        </div>
        <div className="max-h-96 overflow-y-auto">
          <NotificationList orgId={orgId} basePath={basePath} onNavigate={() => setOpen(false)} />
        </div>
        <div className="border-t px-4 py-2 text-sm">
          <Link
            to={`${basePath}/notifications`}
            onClick={() => setOpen(false)}
            className="underline"
          >
            See all notifications
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}
