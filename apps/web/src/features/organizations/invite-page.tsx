import { Loader2, MailWarning, ShieldAlert } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { Logo } from '@/components/brand/logo';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useUser } from '@/features/auth/use-auth';
import { ROLE_LABELS } from '@/lib/role-labels';
import { toastError } from '@/lib/toast-error';
import {
  useAcceptInvitation,
  usePreviewInvitation,
  useRejectInvitation,
} from './use-organizations';

/** Opened from the private link an Owner/Admin sends. The secret token is in the address. */
export function InvitePage() {
  const { token = '' } = useParams();
  const user = useUser();
  const navigate = useNavigate();
  const preview = usePreviewInvitation(token);
  const accept = useAcceptInvitation();
  const reject = useRejectInvitation();
  const invitation = preview.data;

  return (
    <div className="flex min-h-screen flex-col items-center px-4 py-10">
      <Link to="/dashboard" aria-label="WorkSync home">
        <Logo />
      </Link>
      <main className="flex w-full max-w-md flex-1 flex-col justify-center">
        {preview.isPending ? (
          <div className="flex justify-center" role="status">
            <Loader2 className="text-muted-foreground size-6 animate-spin" aria-hidden />
            <span className="sr-only">Loading invitation…</span>
          </div>
        ) : !invitation ? (
          <Card>
            <CardHeader>
              <div className="bg-muted text-muted-foreground mb-2 flex size-10 items-center justify-center rounded-lg">
                <ShieldAlert className="size-5" aria-hidden />
              </div>
              <CardTitle className="text-xl">Invitation not available</CardTitle>
              <CardDescription>
                This link is invalid, has already been used, or has expired. Ask the person who
                invited you to send a new one.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button asChild variant="outline">
                <Link to="/dashboard">Go to my organizations</Link>
              </Button>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle className="text-xl">Join {invitation.organizationName}</CardTitle>
              <CardDescription>
                {invitation.invitedByName} invited you to join as{' '}
                <Badge variant="secondary">{ROLE_LABELS[invitation.role]}</Badge>. The invitation
                expires {new Date(invitation.expiresAt).toLocaleDateString()}.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {!invitation.emailMatches && (
                <div
                  role="alert"
                  className="border-warning/50 bg-warning/10 flex gap-3 rounded-lg border p-3 text-sm"
                >
                  <MailWarning className="mt-0.5 size-4 shrink-0" aria-hidden />
                  <p>
                    This invitation was sent to <strong>{invitation.invitedEmail}</strong>, but you
                    are signed in as <strong>{user.email}</strong>. Sign out and sign in (or
                    register) with the invited address to accept it.
                  </p>
                </div>
              )}
              <div className="flex gap-2">
                <Button
                  disabled={!invitation.emailMatches || accept.isPending || reject.isPending}
                  onClick={() =>
                    accept.mutate(token, {
                      onSuccess: (org) => {
                        toast.success(`Welcome to ${org.name}!`);
                        void navigate(`/o/${org.slug}/dashboard`, { replace: true });
                      },
                      onError: toastError,
                    })
                  }
                >
                  {accept.isPending && <Loader2 className="animate-spin" aria-hidden />}
                  Accept invitation
                </Button>
                <Button
                  variant="ghost"
                  disabled={!invitation.emailMatches || accept.isPending || reject.isPending}
                  onClick={() =>
                    reject.mutate(token, {
                      onSuccess: () => {
                        toast.success('Invitation declined');
                        void navigate('/dashboard', { replace: true });
                      },
                      onError: toastError,
                    })
                  }
                >
                  Decline
                </Button>
              </div>
            </CardContent>
          </Card>
        )}
      </main>
    </div>
  );
}
