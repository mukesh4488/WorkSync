import { Loader2 } from 'lucide-react';
import { Navigate, Outlet, useLocation, useSearchParams } from 'react-router-dom';
import { safeRedirectPath } from '@/lib/safe-redirect';
import { useCurrentUser } from './use-auth';
import { UserContext } from './user-context';

function FullPageSpinner() {
  return (
    <div className="flex min-h-screen items-center justify-center" role="status" aria-live="polite">
      <Loader2 className="text-muted-foreground size-6 animate-spin" aria-hidden />
      <span className="sr-only">Loading…</span>
    </div>
  );
}

/** Pages inside require login; otherwise redirect to /login and remember where the user was going. */
export function RequireAuth() {
  const { data: user, isPending } = useCurrentUser();
  const location = useLocation();

  if (isPending) return <FullPageSpinner />;
  if (!user) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  return (
    <UserContext.Provider value={user}>
      <Outlet />
    </UserContext.Provider>
  );
}

/** Login/register pages: logged-in users are sent on to the app instead. */
export function GuestOnly() {
  const { data: user, isPending } = useCurrentUser();
  const [params] = useSearchParams();

  if (isPending) return <FullPageSpinner />;
  if (user) return <Navigate to={safeRedirectPath(params.get('next'))} replace />;
  return <Outlet />;
}
