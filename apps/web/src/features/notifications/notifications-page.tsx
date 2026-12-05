import { useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { useOrg } from '@/features/organizations/org-context';
import { NotificationList } from './notification-list';
import { useMarkAllRead, useUnreadCount } from './use-notifications';

export function NotificationsPage() {
  const { org, basePath } = useOrg();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const unread = useUnreadCount(org.id);
  const markAll = useMarkAllRead(org.id);

  return (
    <>
      <PageHeader
        title="Notifications"
        description="Assignments, mentions and failed automations."
        breadcrumbs={[{ label: org.name, to: `${basePath}/dashboard` }, { label: 'Notifications' }]}
        actions={
          <Button asChild variant="outline" size="sm">
            <Link to={`${basePath}/settings/notifications`}>Preferences</Link>
          </Button>
        }
      />
      <div className="mb-3 flex items-center gap-2">
        <Button
          size="sm"
          variant={unreadOnly ? 'default' : 'outline'}
          aria-pressed={unreadOnly}
          onClick={() => setUnreadOnly((v) => !v)}
        >
          Unread only
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={(unread.data?.count ?? 0) === 0 || markAll.isPending}
          onClick={() => markAll.mutate()}
        >
          Mark all as read
        </Button>
      </div>
      <div className="rounded-md border">
        <NotificationList orgId={org.id} basePath={basePath} unreadOnly={unreadOnly} />
      </div>
    </>
  );
}
