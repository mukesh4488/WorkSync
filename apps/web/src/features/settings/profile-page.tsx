import { zodResolver } from '@hookform/resolvers/zod';
import { changePasswordSchema, isValidTimeZone } from '@worksync/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { Field, PasswordField } from '@/components/forms/field';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useUser } from '@/features/auth/use-auth';
import { applyServerErrors } from '@/lib/form-errors';
import { useChangePassword, useDeactivateAccount, useUpdateProfile } from './use-account';

const TIME_ZONES = Intl.supportedValuesOf('timeZone');

const profileFormSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  timezone: z.string().trim().refine(isValidTimeZone, 'Choose a valid time zone'),
});
type ProfileForm = z.infer<typeof profileFormSchema>;

function ProfileCard() {
  const user = useUser();
  const update = useUpdateProfile();
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    setError,
    reset,
    formState: { errors, isDirty },
  } = useForm<ProfileForm>({
    resolver: zodResolver(profileFormSchema),
    defaultValues: { name: user.name, timezone: user.timezone },
  });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      const saved = await update.mutateAsync(values);
      reset({ name: saved.name, timezone: saved.timezone });
      toast.success('Profile updated');
    } catch (error) {
      setFormError(applyServerErrors(error, setError, ['name', 'timezone']));
    }
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Profile</CardTitle>
        <CardDescription>How you appear to teammates.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} noValidate className="max-w-md space-y-4">
          {formError && (
            <p role="alert" className="text-destructive text-sm">
              {formError}
            </p>
          )}
          <Field
            label="Email"
            value={user.email}
            readOnly
            disabled
            hint="Email cannot be changed yet."
          />
          <Field
            label="Full name"
            autoComplete="name"
            error={errors.name?.message}
            {...register('name')}
          />
          <Field
            label="Time zone"
            list="time-zones"
            error={errors.timezone?.message}
            hint="Start typing, e.g. Asia/Kolkata or Europe/London."
            {...register('timezone')}
          />
          <datalist id="time-zones">
            {['UTC', ...TIME_ZONES].map((tz) => (
              <option key={tz} value={tz} />
            ))}
          </datalist>
          <Button type="submit" disabled={!isDirty || update.isPending}>
            {update.isPending && <Loader2 className="animate-spin" aria-hidden />}
            Save changes
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

const passwordFormSchema = changePasswordSchema
  .extend({ confirmPassword: z.string() })
  .refine((v) => v.newPassword === v.confirmPassword, {
    path: ['confirmPassword'],
    message: 'Passwords do not match',
  });
type PasswordForm = z.infer<typeof passwordFormSchema>;

function PasswordCard() {
  const change = useChangePassword();
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    setError,
    reset,
    formState: { errors },
  } = useForm<PasswordForm>({ resolver: zodResolver(passwordFormSchema) });

  const onSubmit = handleSubmit(async ({ currentPassword, newPassword }) => {
    setFormError(null);
    try {
      await change.mutateAsync({ currentPassword, newPassword });
      reset();
      toast.success('Password changed. Other devices were signed out.');
    } catch (error) {
      setFormError(applyServerErrors(error, setError, ['currentPassword', 'newPassword']));
    }
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Password</CardTitle>
        <CardDescription>
          Changing your password signs you out on all other devices.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} noValidate className="max-w-md space-y-4">
          {formError && (
            <p role="alert" className="text-destructive text-sm">
              {formError}
            </p>
          )}
          <PasswordField
            label="Current password"
            autoComplete="current-password"
            error={errors.currentPassword?.message}
            {...register('currentPassword')}
          />
          <PasswordField
            label="New password"
            autoComplete="new-password"
            hint="At least 10 characters with upper-case, lower-case and a number."
            error={errors.newPassword?.message}
            {...register('newPassword')}
          />
          <PasswordField
            label="Confirm new password"
            autoComplete="new-password"
            error={errors.confirmPassword?.message}
            {...register('confirmPassword')}
          />
          <Button type="submit" disabled={change.isPending}>
            {change.isPending && <Loader2 className="animate-spin" aria-hidden />}
            Change password
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

const deactivateSchema = z.object({
  password: z.string().min(1, 'Enter your password to confirm'),
});

function DeactivateCard() {
  const deactivate = useDeactivateAccount();
  const [open, setOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<z.infer<typeof deactivateSchema>>({ resolver: zodResolver(deactivateSchema) });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await deactivate.mutateAsync(values);
      toast.success('Your account has been deactivated.');
    } catch (error) {
      setFormError(applyServerErrors(error, setError, ['password']));
    }
  });

  return (
    <Card className="border-destructive/30">
      <CardHeader>
        <CardTitle className="text-destructive">Deactivate account</CardTitle>
        <CardDescription>
          You will be signed out everywhere and will not be able to sign in. Your data is kept.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {!open ? (
          <Button
            variant="outline"
            className="border-destructive/40 text-destructive"
            onClick={() => setOpen(true)}
          >
            Deactivate my account…
          </Button>
        ) : (
          <form onSubmit={onSubmit} noValidate className="max-w-md space-y-4">
            {formError && (
              <p role="alert" className="text-destructive text-sm">
                {formError}
              </p>
            )}
            <PasswordField
              label="Confirm with your password"
              autoComplete="current-password"
              error={errors.password?.message}
              {...register('password')}
            />
            <div className="flex gap-2">
              <Button type="submit" variant="destructive" disabled={deactivate.isPending}>
                {deactivate.isPending && <Loader2 className="animate-spin" aria-hidden />}
                Deactivate account
              </Button>
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}

export function ProfilePage() {
  return (
    <>
      <ProfileCard />
      <PasswordCard />
      <DeactivateCard />
    </>
  );
}
