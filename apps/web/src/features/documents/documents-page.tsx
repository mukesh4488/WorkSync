import { Permission } from '@worksync/shared';
import { FileText, Loader2, Lock, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Field } from '@/components/forms/field';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { useCurrentWorkspace } from '@/features/organizations/use-current-workspace';
import { useProjects } from '@/features/projects/use-projects';
import { ApiError } from '@/lib/api';
import { relativeTime } from '@/lib/task-meta';
import { useDocumentMutations, useDocuments } from './use-documents';

const NO_PROJECT = 'none';

function CreateDocumentDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { org, basePath } = useOrg();
  const { current } = useCurrentWorkspace(org.id);
  const { data: projects } = useProjects(org.id, {
    workspaceId: current?.id,
  } as { q?: string; status?: string; includeArchived?: boolean });
  const { create } = useDocumentMutations(org.id);
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [projectId, setProjectId] = useState(NO_PROJECT);
  const [error, setError] = useState<string | null>(null);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!current) return;
    setError(null);
    create.mutate(
      { workspaceId: current.id, projectId: projectId === NO_PROJECT ? null : projectId, title },
      {
        onSuccess: (doc) => {
          toast.success('Document created');
          setTitle('');
          setProjectId(NO_PROJECT);
          onOpenChange(false);
          void navigate(`${basePath}/documents/${doc.id}`);
        },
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
    <Dialog open={open} onOpenChange={(o) => !create.isPending && onOpenChange(o)}>
      <DialogContent>
        <form onSubmit={submit} className="space-y-4" noValidate>
          <DialogHeader>
            <DialogTitle>New document</DialogTitle>
            <DialogDescription>
              Created in the workspace “{current?.name ?? '…'}”. Everyone in the organization can
              read it; everyone except Viewers can edit it.
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <Field
            label="Title"
            autoFocus
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
          />
          <div className="space-y-1.5">
            <Label htmlFor="document-project">Project (optional)</Label>
            <Select value={projectId} onValueChange={setProjectId}>
              <SelectTrigger id="document-project">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_PROJECT}>Not linked to a project</SelectItem>
                {projects?.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.key} · {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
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
            <Button
              type="submit"
              disabled={create.isPending || title.trim().length === 0 || !current}
            >
              {create.isPending && <Loader2 className="animate-spin" aria-hidden />} Create document
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DocumentsPage() {
  const { org, basePath, can } = useOrg();
  const { current } = useCurrentWorkspace(org.id);
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const { data, isPending, isError } = useDocuments(org.id, {
    workspaceId: current?.id,
    q: q || undefined,
  });
  const canCreate = can(Permission.CONTENT_WRITE);

  return (
    <>
      <PageHeader
        title="Documents"
        description={
          current
            ? `Write together in real time. Showing the workspace “${current.name}”.`
            : undefined
        }
        actions={
          canCreate && (
            <Button onClick={() => setCreating(true)} disabled={!current}>
              <Plus /> New document
            </Button>
          )
        }
      />

      <div className="relative mb-4 max-w-sm">
        <Search className="text-muted-foreground absolute top-2.5 left-3 size-4" aria-hidden />
        <Input
          className="pl-9"
          placeholder="Search documents"
          aria-label="Search documents"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>

      {isPending ? (
        <div className="space-y-2">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : isError ? (
        <p className="text-destructive text-sm">Could not load documents.</p>
      ) : data.items.length === 0 ? (
        <div className="text-muted-foreground flex flex-col items-center gap-2 rounded-xl border border-dashed py-16 text-center text-sm">
          <FileText className="size-8" aria-hidden />
          {q ? 'No document matches your search.' : 'No documents yet.'}
          {!q && canCreate && (
            <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
              Create the first one
            </Button>
          )}
        </div>
      ) : (
        <ul className="divide-y rounded-xl border">
          {data.items.map((doc) => (
            <li key={doc.id}>
              <Link
                to={`${basePath}/documents/${doc.id}`}
                className="hover:bg-accent/50 flex items-center gap-3 px-4 py-3"
              >
                <FileText className="text-muted-foreground size-5 shrink-0" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{doc.title}</p>
                  <p className="text-muted-foreground text-xs">
                    {doc.createdBy.name} · updated {relativeTime(doc.updatedAt)}
                  </p>
                </div>
                {doc.project && <Badge variant="secondary">{doc.project.key}</Badge>}
                {doc.restricted && (
                  <Badge variant="outline">
                    <Lock aria-hidden /> Restricted
                  </Badge>
                )}
                {doc.readOnly && <Badge variant="outline">Archived</Badge>}
              </Link>
            </li>
          ))}
        </ul>
      )}

      <CreateDocumentDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}
