import { MailQuestion } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { AuthLayout } from './auth-layout';

/**
 * Password reset needs an email service, which is not built yet.
 * We say so plainly instead of showing a form that would do nothing.
 */
export function ForgotPasswordPage() {
  return (
    <AuthLayout
      title="Reset your password"
      subtitle="Self-service password reset is not available yet."
      footer={
        <Link to="/login" className="text-primary font-medium hover:underline">
          Back to sign in
        </Link>
      }
    >
      <div className="bg-muted/60 space-y-3 rounded-lg border p-4">
        <div className="flex items-center gap-2">
          <MailQuestion className="text-muted-foreground size-5" aria-hidden />
          <Badge variant="secondary">Coming later</Badge>
        </div>
        <p className="text-muted-foreground text-sm">
          Reset links are sent by email, and WorkSync's email delivery is planned for the
          notifications phase. Until then, if you are signed in on another device you can change
          your password from <strong>Settings → Profile</strong>.
        </p>
      </div>
      <Button asChild variant="outline" className="mt-4 w-full">
        <Link to="/login">Return to sign in</Link>
      </Button>
    </AuthLayout>
  );
}
