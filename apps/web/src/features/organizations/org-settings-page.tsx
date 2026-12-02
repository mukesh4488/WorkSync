import { zodResolver } from '@hookform/resolvers/zod';
import {
  Permission,
  updateOrganizationSchema,
  type MemberDto,
  type UpdateOrganizationInput,
} from '@worksync/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { z } from 'zod';
import { Field, PasswordField } from '@/components/forms/field';
import { SectionHeader } from '@/components/layout/section-header';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useUser } from '@/features/auth/use-auth';
import { applyServerErrors } from '@/lib/form-errors';
import { ROLE_LABELS } from '@/lib/role-labels';
import { toastError } from '@/lib/toast-error';
import { useOrg } from './org-context';
import {
  useDeleteOrganization,
  useLeaveOrganization,
  useMembers,
  useOrganizationDetail,
  useTransferOwnership,
  useUpdateOrganization,
} from './use-organizations';
import { useWorkspaceStore } from './workspace-store';

// ------------------------------------------------------------- General

function GeneralCard() {
  const { org, can } = useOrg();
  const update = useUpdateOrganization(org.id);
  const canEdit = can(Permission.ORG_UPDATE);
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    setError,
    reset,
    formState: { errors, isDirty },
  } = useForm<UpdateOrganizationInput>({
    resolver: zodResolver(updateOrganizationSchema),
    defaultValues: { name: org.name },
  });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await update.mutateAsync(values);
      reset({ name: values.name });
      toast.success('Organization updated');
    } catch (error) {
      setFormError(applyServerErrors(error, setError, ['name']));
    }
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>General</CardTitle>
        <CardDescription>
          {canEdit ? 'The name your team sees.' : 'Only Owners and Admins can edit these details.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} noValidate className="max-w-md space-y-4">
          {formError && (
            <p role="alert" className="text-destructive text-sm">
              {formError}
            </p>
          )}
          <Field
            label="Organization name"
            disabled={!canEdit}
            error={errors.name?.message}
            {...register('name')}
          />
          <Field
            label="Address"
            value={`/o/${org.slug}`}
            readOnly
            disabled
            hint="The address never changes."
          />
          {canEdit && (
            <Button type="submit" disabled={!isDirty || update.isPending}>
              {update.isPending && <Loader2 className="animate-spin" aria-hidden />}
              Save changes
            </Button>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------- Transfer ownership

const transferSchema = z.object({
  userId: z.string().min(1, 'Choose the new owner'),
  password: z.string().min(1, 'Enter your password'),
});
type TransferForm = z.infer<typeof transferSchema>;

function TransferDialog({
  open,
  onOpenChange,
  candidates,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  candidates: MemberDto[];
}) {
  const { org } = useOrg();
  const transfer = useTransferOwnership(org.id);
  const [selected, setSelected] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    setError,
    setValue,
    reset,
    formState: { errors },
  } = useForm<TransferForm>({
    resolver: zodResolver(transferSchema),
    defaultValues: { userId: '', password: '' },
  });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await transfer.mutateAsync(values);
      toast.success('Ownership transferred. You are now an Admin.');
      reset();
      setSelected('');
      onOpenChange(false);
    } catch (error) {
      setFormError(applyServerErrors(error, setError, ['userId', 'password']));
    }
  });

  return (
    <Dialog open={open} onOpenChange={(o) => !transfer.isPending && onOpenChange(o)}>
      <DialogContent>
        <form onSubmit={onSubmit} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>Transfer ownership</DialogTitle>
            <DialogDescription>
              The new owner gets full control, including deleting the organization. You will become
              an Admin and cannot undo this yourself.
            </DialogDescription>
          </DialogHeader>
          {formError && (
            <p role="alert" className="text-destructive text-sm">
              {formError}
            </p>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="new-owner">New owner</Label>
            <Select
              value={selected}
              onValueChange={(v) => {
                setSelected(v);
                setValue('userId', v, { shouldValidate: true });
              }}
            >
              <SelectTrigger id="new-owner" className="w-full">
                <SelectValue placeholder="Choose a member" />
              </SelectTrigger>
              <SelectContent>
                {candidates.map((m) => (
                  <SelectItem key={m.userId} value={m.userId}>
                    {m.name} ({m.email})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.userId && (
              <p role="alert" className="text-destructive text-sm">
                {errors.userId.message}
              </p>
            )}
          </div>
          <PasswordField
            label="Confirm with your password"
            autoComplete="current-password"
            error={errors.password?.message}
            {...register('password')}
          />
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={transfer.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={transfer.isPending}>
              {transfer.isPending && <Loader2 className="animate-spin" aria-hidden />}
              Transfer ownership
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ----------------------------------------------------- Delete organization

function DeleteDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { org } = useOrg();
  const navigate = useNavigate();
  const remove = useDeleteOrganization(org.id);
  const clear = useWorkspaceStore((s) => s.clear);
  const [formError, setFormError] = useState<string | null>(null);

  const schema = z.object({
    confirmName: z.string().refine((v) => v.trim() === org.name, 'The name does not match'),
    password: z.string().min(1, 'Enter your password'),
  });
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: { confirmName: '', password: '' },
  });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await remove.mutateAsync(values);
      clear();
      toast.success(`“${org.name}” was deleted`);
      void navigate('/dashboard', { replace: true });
    } catch (error) {
      setFormError(applyServerErrors(error, setError, ['confirmName', 'password']));
    }
  });

  return (
    <Dialog open={open} onOpenChange={(o) => !remove.isPending && onOpenChange(o)}>
      <DialogContent>
        <form onSubmit={onSubmit} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>Delete “{org.name}”?</DialogTitle>
            <DialogDescription>
              This permanently deletes the organization, all its workspaces, members and
              invitations. <strong>It cannot be undone.</strong>
            </DialogDescription>
          </DialogHeader>
          {formError && (
            <p role="alert" className="text-destructive text-sm">
              {formError}
            </p>
          )}
          <Field
            label={`Type “${org.name}” to confirm`}
            autoComplete="off"
            error={errors.confirmName?.message}
            {...register('confirmName')}
          />
          <PasswordField
            label="Your password"
            autoComplete="current-password"
            error={errors.password?.message}
            {...register('password')}
          />
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={remove.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={remove.isPending}>
              {remove.isPending && <Loader2 className="animate-spin" aria-hidden />}
              Delete organization
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// --------------------------------------------------------- Danger zone

function DangerZone() {
  const { org, role, can } = useOrg();
  const me = useUser();
  const navigate = useNavigate();
  const { data: members = [] } = useMembers(org.id);
  const leave = useLeaveOrganization(org.id);
  const clear = useWorkspaceStore((s) => s.clear);
  const [transferOpen, setTransferOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);

  const candidates = members.filter((m) => m.userId !== me.id);

  return (
    <Card className="border-destructive/30">
      <CardHeader>
        <CardTitle className="text-destructive">Danger zone</CardTitle>
        <CardDescription>You are {ROLE_LABELS[role]} of this organization.</CardDescription>
      </CardHeader>
      <CardContent className="divide-y">
        {can(Permission.ORG_TRANSFER_OWNERSHIP) && (
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4">
            <div>
              <p className="text-sm font-medium">Transfer ownership</p>
              <p className="text-muted-foreground text-sm">
                Hand the organization to another member.
              </p>
            </div>
            <Button
              variant="outline"
              disabled={candidates.length === 0}
              title={candidates.length === 0 ? 'Invite a member first' : undefined}
              onClick={() => setTransferOpen(true)}
            >
              Transfer…
            </Button>
          </div>
        )}
        {role !== 'OWNER' && (
          <div className="flex flex-wrap items-center justify-between gap-3 py-4">
            <div>
              <p className="text-sm font-medium">Leave organization</p>
              <p className="text-muted-foreground text-sm">You will lose access immediately.</p>
            </div>
            <Button
              variant="outline"
              className="text-destructive"
              onClick={() => setLeaveOpen(true)}
            >
              Leave…
            </Button>
          </div>
        )}
        {can(Permission.ORG_DELETE) && (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-4">
            <div>
              <p className="text-sm font-medium">Delete organization</p>
              <p className="text-muted-foreground text-sm">
                Permanently removes everything inside it.
              </p>
            </div>
            <Button variant="destructive" onClick={() => setDeleteOpen(true)}>
              Delete…
            </Button>
          </div>
        )}
      </CardContent>

      <TransferDialog open={transferOpen} onOpenChange={setTransferOpen} candidates={candidates} />
      <DeleteDialog open={deleteOpen} onOpenChange={setDeleteOpen} />
      <ConfirmDialog
        open={leaveOpen}
        onOpenChange={setLeaveOpen}
        title={`Leave “${org.name}”?`}
        description="You will lose access immediately. An Owner or Admin can invite you back."
        confirmLabel="Leave organization"
        destructive
        pending={leave.isPending}
        onConfirm={() =>
          leave.mutate(undefined, {
            onSuccess: () => {
              clear();
              toast.success(`You left “${org.name}”`);
              void navigate('/dashboard', { replace: true });
            },
            onError: toastError,
          })
        }
      />
    </Card>
  );
}

export function OrgSettingsPage() {
  const { org } = useOrg();
  const { data: detail } = useOrganizationDetail(org.id);

  return (
    <>
      <SectionHeader
        title="Organization"
        description={
          detail ? `${detail.memberCount} members · ${detail.workspaceCount} workspaces` : undefined
        }
      />
      <div className="space-y-6">
        <GeneralCard />
        <DangerZone />
      </div>
    </>
  );
}
