import { zodResolver } from '@hookform/resolvers/zod';
import {
  assignableRoles,
  canManageMember,
  createInvitationSchema,
  Permission,
  type CreatedInvitationDto,
  type CreateInvitationInput,
  type MemberDto,
  type OrganizationRole,
} from '@worksync/shared';
import { Check, Copy, Loader2, Trash2, UserMinus } from 'lucide-react';
import { useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Field } from '@/components/forms/field';
import { SectionHeader } from '@/components/layout/section-header';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useUser } from '@/features/auth/use-auth';
import { applyServerErrors } from '@/lib/form-errors';
import { ROLE_DESCRIPTIONS, ROLE_LABELS } from '@/lib/role-labels';
import { toastError } from '@/lib/toast-error';
import { useOrg } from './org-context';
import {
  useChangeRole,
  useInvitations,
  useInvite,
  useMembers,
  useRemoveMember,
  useRevokeInvitation,
} from './use-organizations';

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('');
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

// ------------------------------------------------------------- Member row

function MemberRow({
  member,
  myRole,
  orgId,
}: {
  member: MemberDto;
  myRole: OrganizationRole;
  orgId: string;
}) {
  const me = useUser();
  const changeRole = useChangeRole(orgId);
  const removeMember = useRemoveMember(orgId);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const isMe = member.userId === me.id;
  const manageable = !isMe && canManageMember(myRole, member.role);
  const roles = assignableRoles(myRole);

  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <Avatar className="size-9">
        <AvatarFallback className="bg-accent text-accent-foreground text-xs font-semibold">
          {initials(member.name)}
        </AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">
          {member.name} {isMe && <Badge variant="secondary">You</Badge>}
        </p>
        <p className="text-muted-foreground truncate text-xs">{member.email}</p>
      </div>
      <p className="text-muted-foreground hidden text-xs md:block">
        Joined {formatDate(member.joinedAt)}
      </p>

      {manageable ? (
        <>
          <Select
            value={member.role}
            onValueChange={(role) =>
              changeRole.mutate(
                { userId: member.userId, role: role as Exclude<OrganizationRole, 'OWNER'> },
                {
                  onSuccess: () =>
                    toast.success(`${member.name} is now ${ROLE_LABELS[role as OrganizationRole]}`),
                  onError: toastError,
                },
              )
            }
            disabled={changeRole.isPending}
          >
            <SelectTrigger className="w-44" aria-label={`Role of ${member.name}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {roles.map((role) => (
                <SelectItem key={role} value={role}>
                  {ROLE_LABELS[role]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Remove ${member.name}`}
            onClick={() => setConfirmRemove(true)}
          >
            <UserMinus />
          </Button>
          <ConfirmDialog
            open={confirmRemove}
            onOpenChange={setConfirmRemove}
            title={`Remove ${member.name}?`}
            description="They will lose access to this organization immediately. You can invite them again later."
            confirmLabel="Remove member"
            destructive
            pending={removeMember.isPending}
            onConfirm={() =>
              removeMember.mutate(member.userId, {
                onSuccess: () => {
                  setConfirmRemove(false);
                  toast.success(`${member.name} was removed`);
                },
                onError: toastError,
              })
            }
          />
        </>
      ) : (
        <Badge variant="outline" className="w-44 justify-center">
          {ROLE_LABELS[member.role]}
        </Badge>
      )}
    </li>
  );
}

// ------------------------------------------------------------ Invite form

function InviteCard({ orgId, myRole }: { orgId: string; myRole: OrganizationRole }) {
  const invite = useInvite(orgId);
  const roles = assignableRoles(myRole);
  const [created, setCreated] = useState<CreatedInvitationDto | null>(null);
  const [copied, setCopied] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const {
    register,
    control,
    handleSubmit,
    setError,
    reset,
    formState: { errors },
  } = useForm<CreateInvitationInput>({
    resolver: zodResolver(createInvitationSchema),
    defaultValues: { email: '', role: 'MEMBER' },
  });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    setCreated(null);
    try {
      setCreated(await invite.mutateAsync(values));
      reset({ email: '', role: values.role });
    } catch (error) {
      setFormError(applyServerErrors(error, setError, ['email', 'role']));
    }
  });

  const link = created ? `${window.location.origin}/invite/${created.token}` : '';

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Could not copy. Select the link and copy it manually.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Invite someone</CardTitle>
        <CardDescription>
          Email delivery is not built yet, so you will get a private link to send to the person
          yourself. The link works once, for 7 days, and only for the email address you enter.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form onSubmit={onSubmit} noValidate className="flex flex-wrap items-start gap-3">
          <Field
            label="Email address"
            type="email"
            placeholder="teammate@company.com"
            className="min-w-60 flex-1"
            error={errors.email?.message}
            {...register('email')}
          />
          <div className="w-52 space-y-1.5">
            <Label htmlFor="invite-role">Role</Label>
            <Controller
              control={control}
              name="role"
              render={({ field }) => (
                <Select value={field.value} onValueChange={field.onChange}>
                  <SelectTrigger id="invite-role" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {roles.map((role) => (
                      <SelectItem key={role} value={role}>
                        {ROLE_LABELS[role]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </div>
          <Button type="submit" className="mt-[1.375rem]" disabled={invite.isPending}>
            {invite.isPending && <Loader2 className="animate-spin" aria-hidden />}
            Create invitation
          </Button>
        </form>
        {formError && (
          <p role="alert" className="text-destructive text-sm">
            {formError}
          </p>
        )}

        {created && (
          <div className="bg-accent/50 space-y-2 rounded-lg border p-4" role="status">
            <p className="text-sm font-medium">
              Invitation created for {created.email} as {ROLE_LABELS[created.role]}
            </p>
            <p className="text-muted-foreground text-sm">
              Copy this link and send it to them. <strong>It is shown only once</strong> and cannot
              be recovered; if you lose it, revoke the invitation and create a new one.
            </p>
            <div className="flex gap-2">
              <input
                readOnly
                value={link}
                aria-label="Invitation link"
                onFocus={(e) => e.currentTarget.select()}
                className="bg-background flex-1 rounded-md border px-3 py-2 font-mono text-xs"
              />
              <Button type="button" variant="outline" onClick={() => void copy()}>
                {copied ? <Check /> : <Copy />} {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------ Pending invitations

function PendingInvitations({ orgId, myRole }: { orgId: string; myRole: OrganizationRole }) {
  const { data: invitations, isPending } = useInvitations(orgId, true);
  const revoke = useRevokeInvitation(orgId);
  const revocable = assignableRoles(myRole);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Pending invitations</CardTitle>
        <CardDescription>People who have been invited but have not joined yet.</CardDescription>
      </CardHeader>
      <CardContent>
        {isPending ? (
          <Skeleton className="h-10 w-full" />
        ) : invitations && invitations.length > 0 ? (
          <ul className="divide-y">
            {invitations.map((inv) => (
              <li key={inv.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{inv.email}</p>
                  <p className="text-muted-foreground text-xs">
                    {ROLE_LABELS[inv.role]} · invited by {inv.invitedByName} · expires{' '}
                    {formatDate(inv.expiresAt)}
                  </p>
                </div>
                {revocable.includes(inv.role) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={revoke.isPending}
                    onClick={() =>
                      revoke.mutate(inv.id, {
                        onSuccess: () => toast.success('Invitation revoked'),
                        onError: toastError,
                      })
                    }
                  >
                    <Trash2 /> Revoke
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground text-sm">No pending invitations.</p>
        )}
      </CardContent>
    </Card>
  );
}

// -------------------------------------------------------------------- Page

export function MembersPage() {
  const { org, role, can } = useOrg();
  const { data: members, isPending } = useMembers(org.id);
  const canManage = can(Permission.MEMBER_MANAGE);

  return (
    <>
      <SectionHeader
        title="Members & roles"
        description={`People in ${org.name} and what they can do.`}
      />
      <div className="space-y-6">
        {canManage && <InviteCard orgId={org.id} myRole={role} />}

        <Card>
          <CardHeader>
            <CardTitle>
              Members{' '}
              {members && (
                <span className="text-muted-foreground font-normal">({members.length})</span>
              )}
            </CardTitle>
            {!canManage && (
              <CardDescription>
                Only Owners and Admins can change roles or invite people.
              </CardDescription>
            )}
          </CardHeader>
          <CardContent>
            {isPending ? (
              <div className="space-y-3">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : (
              <ul className="divide-y">
                {members?.map((m) => (
                  <MemberRow key={m.userId} member={m} myRole={role} orgId={org.id} />
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {canManage && <PendingInvitations orgId={org.id} myRole={role} />}

        <Card>
          <CardHeader>
            <CardTitle>What each role can do</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
              {(
                ['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'DEVELOPER', 'MEMBER', 'VIEWER'] as const
              ).map((r) => (
                <div key={r} className="contents">
                  <dt className="font-medium">{ROLE_LABELS[r]}</dt>
                  <dd className="text-muted-foreground">{ROLE_DESCRIPTIONS[r]}</dd>
                </div>
              ))}
            </dl>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
