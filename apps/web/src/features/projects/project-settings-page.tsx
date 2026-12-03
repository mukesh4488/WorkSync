import { PROJECT_STATUSES, type LabelDto, type ProjectStatus } from '@worksync/shared';
import { Loader2, Trash2, UserMinus } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Field } from '@/components/forms/field';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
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
import { Textarea } from '@/components/ui/textarea';
import { GitHubProjectCard } from '@/features/integrations/github-project-card';
import { useMembers } from '@/features/organizations/use-organizations';
import { useOrg } from '@/features/organizations/org-context';
import { ApiError } from '@/lib/api';
import { initials, PROJECT_STATUS_LABELS } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import { LabelChip } from './task-parts';
import { useProjectCtx } from './project-context';
import { useLabels, useProjectMembers, useProjectMutations } from './use-projects';

// ------------------------------------------------------------------ details

function DetailsCard() {
  const { org } = useOrg();
  const { project, canManage } = useProjectCtx();
  const { update } = useProjectMutations(org.id);
  const archived = Boolean(project.archivedAt);
  const editable = canManage && !archived;

  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? '');
  const [status, setStatus] = useState<ProjectStatus>(project.status);
  const [startDate, setStartDate] = useState(project.startDate ?? '');
  const [dueDate, setDueDate] = useState(project.dueDate ?? '');
  const [error, setError] = useState<string | null>(null);
  // When the saved project changes, reset the form to the new saved values.
  const serverKey = [
    project.name,
    project.description,
    project.status,
    project.startDate,
    project.dueDate,
  ].join('\u0000');
  const [seenKey, setSeenKey] = useState(serverKey);
  if (seenKey !== serverKey) {
    setSeenKey(serverKey);
    setName(project.name);
    setDescription(project.description ?? '');
    setStatus(project.status);
    setStartDate(project.startDate ?? '');
    setDueDate(project.dueDate ?? '');
  }

  const dirty =
    name !== project.name ||
    description !== (project.description ?? '') ||
    status !== project.status ||
    startDate !== (project.startDate ?? '') ||
    dueDate !== (project.dueDate ?? '');

  function save(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    update.mutate(
      {
        id: project.id,
        name,
        description: description || null,
        status,
        startDate: startDate || null,
        dueDate: dueDate || null,
      },
      {
        onSuccess: () => toast.success('Project updated'),
        onError: (e) =>
          setError(
            e instanceof ApiError
              ? e.details?.map((d) => d.message).join(' ') || e.message
              : 'Something went wrong.',
          ),
      },
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Details</CardTitle>
        <CardDescription>
          {editable
            ? 'The task key (' + project.key + ') cannot be changed.'
            : archived
              ? 'Restore the project to edit it.'
              : 'Only Project Managers and above can edit these details.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={save} className="max-w-lg space-y-4" noValidate>
          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <Field
            label="Name"
            value={name}
            disabled={!editable}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="space-y-1.5">
            <Label htmlFor="project-description">Description</Label>
            <Textarea
              id="project-description"
              rows={3}
              value={description}
              disabled={!editable}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="project-status">Status</Label>
            <Select
              value={status}
              disabled={!editable}
              onValueChange={(v) => setStatus(v as ProjectStatus)}
            >
              <SelectTrigger id="project-status" className="w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PROJECT_STATUSES.map((s) => (
                  <SelectItem key={s} value={s}>
                    {PROJECT_STATUS_LABELS[s]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field
              label="Start date"
              type="date"
              value={startDate}
              disabled={!editable}
              onChange={(e) => setStartDate(e.target.value)}
            />
            <Field
              label="Due date"
              type="date"
              value={dueDate}
              disabled={!editable}
              onChange={(e) => setDueDate(e.target.value)}
            />
          </div>
          {editable && (
            <Button type="submit" disabled={!dirty || update.isPending || name.trim().length < 2}>
              {update.isPending && <Loader2 className="animate-spin" aria-hidden />} Save changes
            </Button>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

// --------------------------------------------------------------------- team

function TeamCard() {
  const { org } = useOrg();
  const { project, canManage } = useProjectCtx();
  const { data: team = [] } = useProjectMembers(org.id, project.id);
  const { data: orgMembers = [] } = useMembers(org.id);
  const { addMember, removeMember } = useProjectMutations(org.id);
  const [choice, setChoice] = useState('');
  const archived = Boolean(project.archivedAt);
  const available = orgMembers.filter((m) => !team.some((t) => t.user.id === m.userId));

  return (
    <Card>
      <CardHeader>
        <CardTitle>Team</CardTitle>
        <CardDescription>
          The people working on this project. Everyone in the organization can still see it; the
          roles in your organization decide who can edit.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <ul className="divide-y">
          {team.map((m) => (
            <li key={m.user.id} className="flex items-center gap-3 py-2">
              <Avatar className="size-8">
                <AvatarFallback className="bg-accent text-accent-foreground text-xs font-semibold">
                  {initials(m.user.name)}
                </AvatarFallback>
              </Avatar>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{m.user.name}</p>
                <p className="text-muted-foreground truncate text-xs">{m.user.email}</p>
              </div>
              {canManage && !archived && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove ${m.user.name} from the project`}
                  onClick={() =>
                    removeMember.mutate(
                      { projectId: project.id, userId: m.user.id },
                      { onError: toastError },
                    )
                  }
                >
                  <UserMinus />
                </Button>
              )}
            </li>
          ))}
        </ul>
        {canManage && !archived && available.length > 0 && (
          <Select
            value={choice}
            onValueChange={(userId) => {
              setChoice('');
              addMember.mutate({ projectId: project.id, userId }, { onError: toastError });
            }}
          >
            <SelectTrigger className="w-72" aria-label="Add a team member">
              <SelectValue placeholder="Add a team member…" />
            </SelectTrigger>
            <SelectContent>
              {available.map((m) => (
                <SelectItem key={m.userId} value={m.userId}>
                  {m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------------------- labels

function LabelRow({
  label,
  editable,
  projectId,
  orgId,
}: {
  label: LabelDto;
  editable: boolean;
  projectId: string;
  orgId: string;
}) {
  const { updateLabel, deleteLabel } = useProjectMutations(orgId);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(label.name);
  const [color, setColor] = useState(label.color);

  return (
    <li className="flex items-center gap-3 py-2">
      {editing ? (
        <>
          <input
            type="color"
            value={color}
            onChange={(e) => setColor(e.target.value)}
            aria-label="Label colour"
            className="size-8 cursor-pointer rounded border"
          />
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Label name"
            maxLength={30}
            className="bg-background h-9 flex-1 rounded-md border px-3 text-sm"
          />
          <Button
            size="sm"
            disabled={!name.trim() || updateLabel.isPending}
            onClick={() =>
              updateLabel.mutate(
                { projectId, labelId: label.id, name, color },
                { onSuccess: () => setEditing(false), onError: toastError },
              )
            }
          >
            Save
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </>
      ) : (
        <>
          <LabelChip label={label} />
          <span className="flex-1" />
          {editable && (
            <>
              <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                Edit
              </Button>
              <Button
                size="icon"
                variant="ghost"
                aria-label={`Delete label ${label.name}`}
                onClick={() =>
                  deleteLabel.mutate({ projectId, labelId: label.id }, { onError: toastError })
                }
              >
                <Trash2 />
              </Button>
            </>
          )}
        </>
      )}
    </li>
  );
}

function LabelsCard() {
  const { org } = useOrg();
  const { project, canManage } = useProjectCtx();
  const { data: labels = [] } = useLabels(org.id, project.id);
  const { createLabel } = useProjectMutations(org.id);
  const [name, setName] = useState('');
  const [color, setColor] = useState('#4f46e5');
  const editable = canManage && !project.archivedAt;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Labels</CardTitle>
        <CardDescription>
          Labels belong to this project and can be added to its tasks.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {labels.length === 0 ? (
          <p className="text-muted-foreground text-sm">No labels yet.</p>
        ) : (
          <ul className="divide-y">
            {labels.map((l) => (
              <LabelRow
                key={l.id}
                label={l}
                editable={editable}
                projectId={project.id}
                orgId={org.id}
              />
            ))}
          </ul>
        )}
        {editable && (
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              createLabel.mutate(
                { projectId: project.id, name, color },
                { onSuccess: () => setName(''), onError: toastError },
              );
            }}
          >
            <input
              type="color"
              value={color}
              onChange={(e) => setColor(e.target.value)}
              aria-label="New label colour"
              className="size-9 cursor-pointer rounded border"
            />
            <div className="flex-1 space-y-1.5">
              <Label htmlFor="new-label">New label</Label>
              <input
                id="new-label"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={30}
                placeholder="e.g. bug"
                className="bg-background h-9 w-full rounded-md border px-3 text-sm"
              />
            </div>
            <Button type="submit" disabled={!name.trim() || createLabel.isPending}>
              Add label
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}

// -------------------------------------------------------------- danger zone

function DangerZone() {
  const { org, basePath } = useOrg();
  const { project, canManage } = useProjectCtx();
  const { archive, remove } = useProjectMutations(org.id);
  const navigate = useNavigate();
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const archived = Boolean(project.archivedAt);
  if (!canManage) return null;

  return (
    <Card className="border-destructive/30">
      <CardHeader>
        <CardTitle className="text-destructive">Danger zone</CardTitle>
      </CardHeader>
      <CardContent className="divide-y">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-4">
          <div>
            <p className="text-sm font-medium">
              {archived ? 'Restore project' : 'Archive project'}
            </p>
            <p className="text-muted-foreground text-sm">
              {archived
                ? 'Make the project editable again.'
                : 'Makes the project read-only and hides it from lists. You can restore it later.'}
            </p>
          </div>
          <Button
            variant="outline"
            disabled={archive.isPending}
            onClick={() =>
              archived
                ? archive.mutate(
                    { id: project.id, archived: false },
                    { onSuccess: () => toast.success('Project restored'), onError: toastError },
                  )
                : setConfirmArchive(true)
            }
          >
            {archived ? 'Restore…' : 'Archive…'}
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 pt-4">
          <div>
            <p className="text-sm font-medium">Delete project</p>
            <p className="text-muted-foreground text-sm">
              Permanently deletes the project with all its tasks, comments and history. The project
              must be archived first.
            </p>
          </div>
          <Button
            variant="destructive"
            disabled={!archived}
            title={!archived ? 'Archive the project first' : undefined}
            onClick={() => setDeleteOpen(true)}
          >
            Delete…
          </Button>
        </div>
      </CardContent>

      <ConfirmDialog
        open={confirmArchive}
        onOpenChange={setConfirmArchive}
        title={`Archive “${project.name}”?`}
        description="The project becomes read-only: nobody can create or change tasks until it is restored."
        confirmLabel="Archive project"
        pending={archive.isPending}
        onConfirm={() =>
          archive.mutate(
            { id: project.id, archived: true },
            {
              onSuccess: () => {
                setConfirmArchive(false);
                toast.success('Project archived');
              },
              onError: toastError,
            },
          )
        }
      />

      <Dialog open={deleteOpen} onOpenChange={(o) => !remove.isPending && setDeleteOpen(o)}>
        <DialogContent>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              remove.mutate(
                { id: project.id, confirmName },
                {
                  onSuccess: () => {
                    toast.success(`“${project.name}” was deleted`);
                    void navigate(`${basePath}/projects`, { replace: true });
                  },
                  onError: (err) =>
                    setError(
                      err instanceof ApiError
                        ? err.details?.map((d) => d.message).join(' ') || err.message
                        : 'Something went wrong.',
                    ),
                },
              );
            }}
          >
            <DialogHeader>
              <DialogTitle>Delete “{project.name}”?</DialogTitle>
              <DialogDescription>
                This permanently deletes {project.stats.total} task
                {project.stats.total === 1 ? '' : 's'}, their comments and the project history.{' '}
                <strong>It cannot be undone.</strong>
              </DialogDescription>
            </DialogHeader>
            {error && (
              <p role="alert" className="text-destructive text-sm">
                {error}
              </p>
            )}
            <Field
              label={`Type “${project.name}” to confirm`}
              autoComplete="off"
              value={confirmName}
              onChange={(e) => setConfirmName(e.target.value)}
            />
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setDeleteOpen(false)}
                disabled={remove.isPending}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="destructive"
                disabled={remove.isPending || !confirmName}
              >
                {remove.isPending && <Loader2 className="animate-spin" aria-hidden />} Delete
                project
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

export function ProjectSettingsPage() {
  return (
    <div className="max-w-3xl space-y-6">
      <DetailsCard />
      <GitHubProjectCard />
      <TeamCard />
      <LabelsCard />
      <DangerZone />
    </div>
  );
}
