import { zodResolver } from '@hookform/resolvers/zod';
import { loginSchema, type LoginInput } from '@worksync/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Field, PasswordField } from '@/components/forms/field';
import { Button } from '@/components/ui/button';
import { applyServerErrors } from '@/lib/form-errors';
import { safeRedirectPath } from '@/lib/safe-redirect';
import { AuthLayout } from './auth-layout';
import { useLogin } from './use-auth';

export function LoginPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const login = useLogin();
  const [formError, setFormError] = useState<string | null>(null);
  // Keep "where the user was going" (e.g. an invitation link) when they switch to Register.
  const next = params.get('next');
  const nextQuery = next ? `?next=${encodeURIComponent(next)}` : '';

  const {
    register,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<LoginInput>({ resolver: zodResolver(loginSchema) });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await login.mutateAsync(values);
      void navigate(safeRedirectPath(params.get('next')), { replace: true });
    } catch (error) {
      setFormError(applyServerErrors(error, setError, ['email', 'password']));
    }
  });

  return (
    <AuthLayout
      title="Welcome back"
      subtitle="Sign in to your WorkSync account."
      footer={
        <>
          New to WorkSync?{' '}
          <Link to={`/register${nextQuery}`} className="text-primary font-medium hover:underline">
            Create an account
          </Link>
        </>
      }
    >
      <form onSubmit={onSubmit} noValidate className="space-y-4">
        {formError && (
          <div
            role="alert"
            className="border-destructive/30 bg-destructive/5 text-destructive rounded-md border px-3 py-2 text-sm"
          >
            {formError}
          </div>
        )}
        <Field
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="you@company.com"
          error={errors.email?.message}
          {...register('email')}
        />
        <div className="space-y-1.5">
          <PasswordField
            label="Password"
            autoComplete="current-password"
            error={errors.password?.message}
            {...register('password')}
          />
          <div className="text-right">
            <Link
              to="/forgot-password"
              className="text-muted-foreground hover:text-foreground text-sm"
            >
              Forgot password?
            </Link>
          </div>
        </div>
        <Button type="submit" className="w-full" disabled={login.isPending}>
          {login.isPending && <Loader2 className="animate-spin" aria-hidden />}
          Sign in
        </Button>
      </form>
    </AuthLayout>
  );
}
