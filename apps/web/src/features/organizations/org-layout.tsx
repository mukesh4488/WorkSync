import { Loader2 } from 'lucide-react';
import { useEffect, useMemo } from 'react';
import { Link, Outlet, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { RealtimeProvider } from '@/features/realtime/realtime-provider';
import { buildOrgContext, OrgContext } from './org-context';
import { useOrganizations } from './use-organizations';
import { useWorkspaceStore } from './workspace-store';

/**
 * Wraps every page under /o/:orgSlug. It finds the organization with that address
 * among the ones the user BELONGS to. If it is not in that list (wrong address, or an
 * organization the user is not part of) we show "not found", and never reveal whether
 * it exists. The server enforces the same rule on every request.
 */
export function OrgLayout() {
  const { orgSlug } = useParams();
  const { data: orgs, isPending, isError, refetch } = useOrganizations();
  const setLastOrg = useWorkspaceStore((s) => s.setLastOrg);
  const org = orgs?.find((o) => o.slug === orgSlug);

  useEffect(() => {
    if (org) setLastOrg(org.slug);
  }, [org, setLastOrg]);

  const value = useMemo(() => (org ? buildOrgContext(org) : null), [org]);

  if (isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center" role="status">
        <Loader2 className="text-muted-foreground size-6 animate-spin" aria-hidden />
        <span className="sr-only">Loading…</span>
      </div>
    );
  }
  if (isError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center">
        <h1 className="text-xl font-semibold">Could not load your organizations</h1>
        <Button onClick={() => void refetch()}>Try again</Button>
      </div>
    );
  }
  if (!value) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-6 text-center">
        <h1 className="text-2xl font-semibold tracking-tight">Organization not found</h1>
        <p className="text-muted-foreground max-w-sm text-sm">
          It may not exist, or you may not be a member of it.
        </p>
        <Button asChild>
          <Link to="/dashboard">Go to my organizations</Link>
        </Button>
      </div>
    );
  }

  return (
    <OrgContext.Provider value={value}>
      <RealtimeProvider key={value.org.id} orgId={value.org.id}>
        <Outlet />
      </RealtimeProvider>
    </OrgContext.Provider>
  );
}
