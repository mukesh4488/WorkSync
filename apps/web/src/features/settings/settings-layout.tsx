import { Outlet, NavLink } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { useOptionalOrg } from '@/features/organizations/org-context';
import { cn } from '@/lib/utils';

const linkClass = ({ isActive }: { isActive: boolean }) =>
  cn(
    'flex items-center justify-between gap-2 rounded-md px-3 py-2 text-sm font-medium whitespace-nowrap transition-colors',
    isActive
      ? 'bg-accent text-accent-foreground'
      : 'text-muted-foreground hover:bg-muted hover:text-foreground',
  );

/** Settings frame. Inside an organization it also shows that organization's settings. */
export function SettingsLayout() {
  const orgCtx = useOptionalOrg();
  const base = orgCtx ? `${orgCtx.basePath}/settings` : '/settings';

  return (
    <>
      <PageHeader
        title="Settings"
        description={orgCtx ? `Your account and ${orgCtx.org.name}.` : 'Manage your account.'}
        breadcrumbs={[
          orgCtx
            ? { label: orgCtx.org.name, to: `${orgCtx.basePath}/dashboard` }
            : { label: 'Home', to: '/dashboard' },
          { label: 'Settings' },
        ]}
      />
      <div className="grid gap-8 lg:grid-cols-[14rem_minmax(0,1fr)]">
        <nav aria-label="Settings" className="flex gap-1 overflow-x-auto lg:flex-col">
          <NavLink to={`${base}/profile`} className={linkClass}>
            Profile &amp; account
          </NavLink>
          {orgCtx && (
            <>
              <NavLink to={`${base}/organization`} className={linkClass}>
                Organization
              </NavLink>
              <NavLink to={`${base}/workspace`} className={linkClass}>
                Workspaces
              </NavLink>
              <NavLink to={`${base}/members`} className={linkClass}>
                Members &amp; roles
              </NavLink>
              <NavLink to={`${base}/integrations`} className={linkClass}>
                Integrations
              </NavLink>
              <NavLink to={`${base}/notifications`} className={linkClass}>
                Notifications
              </NavLink>
            </>
          )}
        </nav>
        <div className="min-w-0 space-y-6">
          <Outlet />
        </div>
      </div>
    </>
  );
}
