import { Building2, Check, ChevronsUpDown, Layers, Plus, Settings2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Permission } from '@worksync/shared';
import { useOrg } from '@/features/organizations/org-context';
import { useCurrentWorkspace } from '@/features/organizations/use-current-workspace';
import { useOrganizations } from '@/features/organizations/use-organizations';
import { ROLE_LABELS } from '@/lib/role-labels';

const triggerClass =
  'bg-muted/60 hover:bg-muted flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors';

/** Lists the user's organizations and lets them switch or create another. */
export function OrgSwitcher({ onNavigate }: { onNavigate?: () => void }) {
  const { org } = useOrg();
  const { data: orgs = [] } = useOrganizations();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={triggerClass}
          aria-label={`Organization: ${org.name}. Switch organization`}
        >
          <span className="bg-primary text-primary-foreground flex size-7 shrink-0 items-center justify-center rounded-md text-xs font-semibold">
            {org.name.slice(0, 1).toUpperCase()}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{org.name}</span>
            <span className="text-muted-foreground block truncate text-xs">
              {ROLE_LABELS[org.role]}
            </span>
          </span>
          <ChevronsUpDown className="text-muted-foreground size-4 shrink-0" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
          Your organizations
        </DropdownMenuLabel>
        {orgs.map((o) => (
          <DropdownMenuItem key={o.id} asChild>
            <Link to={`/o/${o.slug}/dashboard`} onClick={onNavigate}>
              <Building2 />
              <span className="flex-1 truncate">{o.name}</span>
              {o.id === org.id && <Check className="size-4" aria-label="Current organization" />}
            </Link>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/organizations/new" onClick={onNavigate}>
            <Plus /> Create organization
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Lists the workspaces of the current organization; the choice is remembered. */
export function WorkspaceSwitcher({ onNavigate }: { onNavigate?: () => void }) {
  const { org, basePath, can } = useOrg();
  const { workspaces, current, select } = useCurrentWorkspace(org.id);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={triggerClass}
          aria-label={`Workspace: ${current?.name ?? 'loading'}. Switch workspace`}
        >
          <Layers className="text-muted-foreground size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="text-muted-foreground block text-xs">Workspace</span>
            <span className="block truncate text-sm font-medium">{current?.name ?? '…'}</span>
          </span>
          <ChevronsUpDown className="text-muted-foreground size-4 shrink-0" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
          Workspaces in {org.name}
        </DropdownMenuLabel>
        {workspaces.map((ws) => (
          <DropdownMenuItem key={ws.id} onSelect={() => select(ws.id)}>
            <Layers />
            <span className="flex-1 truncate">{ws.name}</span>
            {ws.id === current?.id && <Check className="size-4" aria-label="Current workspace" />}
          </DropdownMenuItem>
        ))}
        {can(Permission.WORKSPACE_MANAGE) && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <Link to={`${basePath}/settings/workspace`} onClick={onNavigate}>
                <Settings2 /> Manage workspaces
              </Link>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
