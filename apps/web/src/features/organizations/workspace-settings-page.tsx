import { zodResolver } from '@hookform/resolvers/zod';
import {
  createWorkspaceSchema,
  Permission,
  type CreateWorkspaceInput,
  type WorkspaceDto,
} from '@worksync/shared';
import { Check, Loader2, Pencil, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Field } from '@/components/forms/field';
import { SectionHeader } from '@/components/layout/section-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { applyServerErrors } from '@/lib/form-errors';
import { toastError } from '@/lib/toast-error';
import { useOrg } from './org-context';
import { useCurrentWorkspace } from './use-current-workspace';
import {
  useCreateWorkspace,
  useDeleteWorkspace,
  useUpdateWorkspace,
  useWorkspaces,
} from './use-organizations';

function WorkspaceRow({
  workspace,
  orgId,
  canManage,
  isCurrent,
  isOnly,
  onSelect,
}: {
  workspace: WorkspaceDto;
  orgId: string;
  canManage: boolean;
  isCurrent: boolean;
  isOnly: boolean;
  onSelect: () => void;
}) {
  const update = useUpdateWorkspace(orgId);
  const remove = useDeleteWorkspace(orgId);
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [name, setName] = useState(workspace.name);
  const [description, setDescription] = useState(workspace.description ?? '');

  function save() {
    update.mutate(
      { id: workspace.id, name, description },
      {
        onSuccess: () => {
          setEditing(false);
          toast.success('Workspace updated');
        },
        onError: toastError,
      },
    );
  }

  return (
    <li className="py-4">
      {editing ? (
        <div className="max-w-md space-y-3">
          <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} />
          <Field
            label="Description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            hint="Optional, up to 500 characters."
          />
          <div className="flex gap-2">
            <Button size="sm" onClick={save} disabled={update.isPending || !name.trim()}>
              {update.isPending && <Loader2 className="animate-spin" aria-hidden />} Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-2 text-sm font-medium">
              {workspace.name}
              {isCurrent && <Badge variant="secondary">Current</Badge>}
            </p>
            <p className="text-muted-foreground truncate text-xs">
              {workspace.description || 'No description'}
            </p>
          </div>
          {!isCurrent && (
            <Button size="sm" variant="outline" onClick={onSelect}>
              <Check /> Switch to this
            </Button>
          )}
          {canManage && (
            <>
              <Button
                size="icon"
                variant="ghost"
                aria-label={`Edit ${workspace.name}`}
                onClick={() => setEditing(true)}
              >
                <Pencil />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                aria-label={`Delete ${workspace.name}`}
                disabled={isOnly}
                title={isOnly ? 'An organization must keep at least one workspace' : undefined}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 />
              </Button>
              <ConfirmDialog
                open={confirmDelete}
                onOpenChange={setConfirmDelete}
                title={`Delete “${workspace.name}”?`}
                description="Everything inside this workspace will be removed with it. This cannot be undone."
                confirmLabel="Delete workspace"
                destructive
                pending={remove.isPending}
                onConfirm={() =>
                  remove.mutate(workspace.id, {
                    onSuccess: () => {
                      setConfirmDelete(false);
                      toast.success('Workspace deleted');
                    },
                    onError: toastError,
                  })
                }
              />
            </>
          )}
        </div>
      )}
    </li>
  );
}

function CreateWorkspaceCard({ orgId }: { orgId: string }) {
  const create = useCreateWorkspace(orgId);
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    setError,
    reset,
    formState: { errors },
  } = useForm<CreateWorkspaceInput>({ resolver: zodResolver(createWorkspaceSchema) });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await create.mutateAsync(values);
      reset({ name: '', description: '' });
      toast.success('Workspace created');
    } catch (error) {
      setFormError(applyServerErrors(error, setError, ['name', 'description']));
    }
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Create a workspace</CardTitle>
        <CardDescription>
          Workspaces group related projects, documents and conversations.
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
            label="Name"
            placeholder="Platform team"
            error={errors.name?.message}
            {...register('name')}
          />
          <Field
            label="Description (optional)"
            error={errors.description?.message}
            {...register('description')}
          />
          <Button type="submit" disabled={create.isPending}>
            {create.isPending && <Loader2 className="animate-spin" aria-hidden />}
            Create workspace
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

export function WorkspaceSettingsPage() {
  const { org, can } = useOrg();
  const { data: workspaces, isPending } = useWorkspaces(org.id);
  const { current, select } = useCurrentWorkspace(org.id);
  const canManage = can(Permission.WORKSPACE_MANAGE);

  return (
    <>
      <SectionHeader
        title="Workspaces"
        description={`Workspaces in ${org.name}. Switch between them from the sidebar.`}
      />
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle>All workspaces</CardTitle>
            {!canManage && (
              <CardDescription>
                Only Owners and Admins can create, rename or delete workspaces.
              </CardDescription>
            )}
          </CardHeader>
          <CardContent>
            {isPending ? (
              <Skeleton className="h-12 w-full" />
            ) : (
              <ul className="divide-y">
                {workspaces?.map((ws) => (
                  <WorkspaceRow
                    key={ws.id}
                    workspace={ws}
                    orgId={org.id}
                    canManage={canManage}
                    isCurrent={ws.id === current?.id}
                    isOnly={(workspaces?.length ?? 0) <= 1}
                    onSelect={() => select(ws.id)}
                  />
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        {canManage && <CreateWorkspaceCard orgId={org.id} />}
      </div>
    </>
  );
}
