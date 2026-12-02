import { Loader2 } from 'lucide-react';
import { Navigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { useOrganizations } from './use-organizations';
import { useWorkspaceStore } from './workspace-store';

/**
 * "/dashboard": sends the user to the right place.
 * No organizations yet -> create one. Otherwise -> the one they used last (or the first).
 */
export function HomeRedirect() {
  const { data: orgs, isPending, isError, refetch } = useOrganizations();
  const lastSlug = useWorkspaceStore((s) => s.lastOrgSlug);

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
  if (orgs.length === 0) return <Navigate to="/organizations/new" replace />;
  const target = orgs.find((o) => o.slug === lastSlug) ?? orgs[0]!;
  return <Navigate to={`/o/${target.slug}/dashboard`} replace />;
}
