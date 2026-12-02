import { Building2 } from 'lucide-react';
import { NavLink, Link } from 'react-router-dom';
import { LogoMark } from '@/components/brand/logo';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { NAV_ITEMS } from './nav-config';

/** Contents of the left navigation. Used directly on desktop and inside a drawer on mobile. */
export function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-14 items-center px-4">
        <Link
          to="/dashboard"
          onClick={onNavigate}
          className="flex items-center gap-2.5"
          aria-label="WorkSync dashboard"
        >
          <LogoMark className="size-7" />
          <span className="text-base font-semibold tracking-tight">WorkSync</span>
        </Link>
      </div>

      {/* Organization / workspace switcher: shown, but honest about not being available yet. */}
      <div className="px-3 pb-3">
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="bg-muted/60 text-muted-foreground flex cursor-default items-center gap-2.5 rounded-lg border border-dashed px-3 py-2">
              <Building2 className="size-4 shrink-0" aria-hidden />
              <div className="min-w-0 flex-1 text-left">
                <p className="truncate text-sm font-medium">No organization yet</p>
                <p className="truncate text-xs">Available in phase 4</p>
              </div>
            </div>
          </TooltipTrigger>
          <TooltipContent side="right">
            Create and switch organizations and workspaces — arrives in roadmap phase 4.
          </TooltipContent>
        </Tooltip>
      </div>

      <nav aria-label="Main" className="flex-1 space-y-0.5 overflow-y-auto px-3 pb-4">
        {NAV_ITEMS.map(({ label, to, icon: Icon, status }) => (
          <NavLink
            key={to}
            to={to}
            onClick={onNavigate}
            className={({ isActive }) =>
              cn(
                'flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors',
                isActive
                  ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                  : 'text-sidebar-foreground hover:bg-muted',
              )
            }
          >
            <Icon className="size-4.5 shrink-0" aria-hidden />
            <span className="flex-1 truncate">{label}</span>
            {status === 'planned' && (
              <span className="text-muted-foreground text-[10px] font-normal tracking-wide uppercase">
                Soon
              </span>
            )}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}

export function Sidebar() {
  return (
    <aside className="bg-sidebar border-sidebar-border hidden w-64 shrink-0 border-r lg:block">
      <div className="sticky top-0 h-screen">
        <SidebarContent />
      </div>
    </aside>
  );
}
