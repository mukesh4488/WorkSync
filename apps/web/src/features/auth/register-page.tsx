import { zodResolver } from '@hookform/resolvers/zod';
import { registerSchema, type RegisterInput } from '@worksync/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Field, PasswordField } from '@/components/forms/field';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { applyServerErrors } from '@/lib/form-errors';
import { safeRedirectPath } from '@/lib/safe-redirect';
import { AuthLayout } from './auth-layout';
import { useRegister } from './use-auth';

export function RegisterPage() {
  const navigate = useNavigate();
  const registerUser = useRegister();
  const [params] = useSearchParams();
  const [formError, setFormError] = useState<string | null>(null);
  const next = params.get('next');
  const nextQuery = next ? `?next=${encodeURIComponent(next)}` : '';

  const {
    register,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<RegisterInput>({ resolver: zodResolver(registerSchema) });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await registerUser.mutateAsync(values);
      void navigate(safeRedirectPath(next), { replace: true });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setError('email', { type: 'server', message: error.message });
        return;
      }
      setFormError(applyServerErrors(error, setError, ['name', 'email', 'password']));
    }
  });

  return (
    <AuthLayout
      title="Create your account"
      subtitle="Start organising your team's work in one place."
      footer={
        <>
          Already have an account?{' '}
          <Link to={`/login${nextQuery}`} className="text-primary font-medium hover:underline">
            Sign in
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
          label="Full name"
          autoComplete="name"
          placeholder="Ada Lovelace"
          error={errors.name?.message}
          {...register('name')}
        />
        <Field
          label="Work email"
          type="email"
          autoComplete="email"
          placeholder="you@company.com"
          error={errors.email?.message}
          {...register('email')}
        />
        <PasswordField
          label="Password"
          autoComplete="new-password"
          hint="At least 10 characters with upper-case, lower-case and a number."
          error={errors.password?.message}
          {...register('password')}
        />
        <Button type="submit" className="w-full" disabled={registerUser.isPending}>
          {registerUser.isPending && <Loader2 className="animate-spin" aria-hidden />}
          Create account
        </Button>
      </form>
    </AuthLayout>
  );
}
