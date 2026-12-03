import { Permission, PROJECT_STATUSES } from '@worksync/shared';
import { FolderKanban, Loader2, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Field } from '@/components/forms/field';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { useOrg } from '@/features/organizations/org-context';
import { useCurrentWorkspace } from '@/features/organizations/use-current-workspace';
import { ApiError } from '@/lib/api';
import { formatDay, PROJECT_STATUS_LABELS } from '@/lib/task-meta';
import { useProjectMutations, useProjects } from './use-projects';

const ALL = 'all';

function CreateProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const { org, basePath } = useOrg();
  const { current } = useCurrentWorkspace(org.id);
  const { create } = useProjectMutations(org.id);
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [description, setDescription] = useState('');
  const [startDate, setStartDate] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | undefined>();

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!current) return;
    setError(null);
    setKeyError(undefined);
    create.mutate(
      {
        workspaceId: current.id,
        name,
        key: key || undefined,
        description: description || undefined,
        startDate: startDate || null,
        dueDate: dueDate || null,
      },
      {
        onSuccess: (project) => {
          toast.success(`Project “${project.name}” created`);
          onOpenChange(false);
          void navigate(`${basePath}/projects/${project.id}/board`);
        },
        onError: (e) => {
          if (e instanceof ApiError) {
            const forKey = e.details?.find((d) => d.field === 'key');
            if (forKey || (e.status === 409 && /key/i.test(e.message)))
              setKeyError(forKey?.message ?? e.message);
            else setError(e.details?.map((d) => d.message).join(' ') || e.message);
          } else setError('Something went wrong.');
        },
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !create.isPending && onOpenChange(o)}>
      <DialogContent>
        <form onSubmit={submit} className="space-y-4" noValidate>
          <DialogHeader>
            <DialogTitle>New project</DialogTitle>
            <DialogDescription>
              Created in the workspace “{current?.name ?? '…'}”. The key prefixes task numbers (for
              example PT-1).
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <Field
            label="Name"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
          />
          <Field
            label="Key (optional)"
            value={key}
            error={keyError}
            hint="2–10 letters or digits. Leave empty to generate one."
            onChange={(e) => setKey(e.target.value.toUpperCase())}
            maxLength={10}
          />
          <div className="space-y-1.5">
            <Label htmlFor="new-project-description">Description (optional)</Label>
            <Textarea
              id="new-project-description"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field
              label="Start date"
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
            <Field
              label="Due date"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={create.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={create.isPending || name.trim().length < 2 || !current}>
              {create.isPending && <Loader2 className="animate-spin" aria-hidden />} Create project
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ProjectsPage() {
  const { org, basePath, can } = useOrg();
  const { current } = useCurrentWorkspace(org.id);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState(ALL);
  const [archived, setArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const {
    data: projects,
    isPending,
    isError,
  } = useProjects(org.id, {
    workspaceId: current?.id,
    q: q || undefined,
    status: status === ALL ? undefined : status,
    includeArchived: archived || undefined,
  } as { q?: string; status?: string; includeArchived?: boolean });
  const canCreate = can(Permission.PROJECT_MANAGE);
  const filtering = Boolean(q) || status !== ALL || archived;

  return (
    <>
      <PageHeader
        title="Projects"
        description={
          current
            ? `Projects in the workspace “${current.name}”. Switch workspaces from the sidebar.`
            : undefined
        }
        actions={
          canCreate && (
            <Button onClick={() => setCreating(true)} disabled={!current}>
              <Plus /> New project
            </Button>
          )
        }
      />

      <div
        className="mb-5 flex flex-wrap items-center gap-2"
        role="search"
        aria-label="Filter projects"
      >
        <div className="relative min-w-52 flex-1 sm:max-w-xs">
          <Search
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
            aria-hidden
          />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search projects"
            aria-label="Search projects"
            className="pl-9"
          />
        </div>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-40" aria-label="Filter by status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any status</SelectItem>
            {PROJECT_STATUSES.map((s) => (
              <SelectItem key={s} value={s}>
                {PROJECT_STATUS_LABELS[s]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant={archived ? 'default' : 'outline'}
          size="sm"
          aria-pressed={archived}
          onClick={() => setArchived(!archived)}
        >
          Show archived
        </Button>
      </div>

      {isPending ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-40 rounded-xl" />
          ))}
        </div>
      ) : isError ? (
        <p className="py-10 text-center text-sm">Could not load projects.</p>
      ) : projects.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
            <span className="bg-accent text-accent-foreground flex size-12 items-center justify-center rounded-xl">
              <FolderKanban className="size-6" aria-hidden />
            </span>
            <p className="font-medium">
              {filtering ? 'No projects match your filters' : 'No projects yet'}
            </p>
            <p className="text-muted-foreground max-w-sm text-sm">
              {filtering
                ? 'Try a different search or clear the filters.'
                : canCreate
                  ? 'Create your first project to start planning tasks on a board.'
                  : 'Ask an Owner, Admin or Project Manager to create the first project.'}
            </p>
            {!filtering && canCreate && (
              <Button onClick={() => setCreating(true)} disabled={!current}>
                <Plus /> New project
              </Button>
            )}
          </CardContent>
        </Card>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((p) => (
            <li key={p.id}>
              <Link
                to={`${basePath}/projects/${p.id}/board`}
                className="bg-card hover:shadow-sm focus-visible:ring-ring block h-full rounded-xl border p-5 transition-shadow focus-visible:ring-2 focus-visible:outline-none"
              >
                <div className="flex items-start justify-between gap-2">
                  <h2 className="truncate font-semibold">{p.name}</h2>
                  <Badge variant="secondary">{p.key}</Badge>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                  <Badge variant="outline">{PROJECT_STATUS_LABELS[p.status]}</Badge>
                  {p.archivedAt && <Badge variant="outline">Archived</Badge>}
                </div>
                <div className="mt-4">
                  {p.stats.progress === null ? (
                    <p className="text-muted-foreground text-xs">No tasks yet</p>
                  ) : (
                    <>
                      <div className="mb-1 flex justify-between text-xs">
                        <span className="text-muted-foreground">Progress</span>
                        <span className="tabular-nums">{p.stats.progress}%</span>
                      </div>
                      <Progress
                        value={p.stats.progress}
                        className="h-1.5"
                        aria-label={`${p.name} progress`}
                      />
                    </>
                  )}
                </div>
                <p className="text-muted-foreground mt-3 text-xs">
                  {p.stats.open} open
                  {p.stats.overdue > 0 && (
                    <span className="font-medium text-red-600"> · {p.stats.overdue} overdue</span>
                  )}
                  {p.dueDate && ` · due ${formatDay(p.dueDate)}`}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <CreateProjectDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}
