import { Outlet, NavLink } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { cn } from '@/lib/utils';

const links = [
  { to: '/settings/profile', label: 'Profile & account', ready: true },
  { to: '/settings/organization', label: 'Organization', ready: false },
  { to: '/settings/workspace', label: 'Workspace', ready: false },
  { to: '/settings/members', label: 'Members & roles', ready: false },
];

export function SettingsLayout() {
  return (
    <>
      <PageHeader
        title="Settings"
        description="Manage your account, and later your organization and workspace."
        breadcrumbs={[{ label: 'Dashboard', to: '/dashboard' }, { label: 'Settings' }]}
      />
      <div className="grid gap-8 lg:grid-cols-[14rem_minmax(0,1fr)]">
        <nav aria-label="Settings" className="flex gap-1 overflow-x-auto lg:flex-col">
          {links.map(({ to, label, ready }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                cn(
                  'flex items-center justify-between gap-2 rounded-md px-3 py-2 text-sm font-medium whitespace-nowrap transition-colors',
                  isActive
                    ? 'bg-accent text-accent-foreground'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                )
              }
            >
              {label}
              {!ready && (
                <span className="text-[10px] font-normal tracking-wide uppercase">Soon</span>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="min-w-0 space-y-6">
          <Outlet />
        </div>
      </div>
    </>
  );
}
