import { zodResolver } from '@hookform/resolvers/zod';
import { createOrganizationSchema, type CreateOrganizationInput } from '@worksync/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useNavigate } from 'react-router-dom';
import { Logo } from '@/components/brand/logo';
import { Field } from '@/components/forms/field';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { applyServerErrors } from '@/lib/form-errors';
import { useCreateOrganization, useOrganizations } from './use-organizations';

export function CreateOrganizationPage() {
  const navigate = useNavigate();
  const create = useCreateOrganization();
  const { data: orgs = [] } = useOrganizations();
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<CreateOrganizationInput>({ resolver: zodResolver(createOrganizationSchema) });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      const org = await create.mutateAsync(values);
      void navigate(`/o/${org.slug}/dashboard`, { replace: true });
    } catch (error) {
      setFormError(applyServerErrors(error, setError, ['name']));
    }
  });

  return (
    <div className="flex min-h-screen flex-col items-center px-4 py-10">
      <Link to="/dashboard" aria-label="WorkSync home">
        <Logo />
      </Link>
      <main className="flex w-full max-w-md flex-1 flex-col justify-center">
        <Card>
          <CardHeader>
            <CardTitle className="text-xl">Create your organization</CardTitle>
            <CardDescription>
              An organization is your team's home. You will be its Owner, and a first workspace
              called “General” is created for you. You can invite people next.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={onSubmit} noValidate className="space-y-4">
              {formError && (
                <p role="alert" className="text-destructive text-sm">
                  {formError}
                </p>
              )}
              <Field
                label="Organization name"
                placeholder="Acme Engineering"
                autoFocus
                error={errors.name?.message}
                {...register('name')}
              />
              <div className="flex gap-2">
                <Button type="submit" disabled={create.isPending}>
                  {create.isPending && <Loader2 className="animate-spin" aria-hidden />}
                  Create organization
                </Button>
                {orgs.length > 0 && (
                  <Button asChild variant="ghost">
                    <Link to="/dashboard">Cancel</Link>
                  </Button>
                )}
              </div>
            </form>
          </CardContent>
        </Card>
        <p className="text-muted-foreground mt-4 text-center text-sm">
          Were you invited to an existing organization? Open the invitation link you were sent while
          signed in with the invited email address.
        </p>
      </main>
    </div>
  );
}
