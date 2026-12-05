import { Permission, roleHasPermission } from '@worksync/shared';
import { ArrowLeft, Loader2, Lock, MessageSquare, Share2, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useUser } from '@/features/auth/use-auth';
import { useOrg } from '@/features/organizations/org-context';
import { PresenceAvatars } from '@/features/realtime/presence-ui';
import { ApiError } from '@/lib/api';
import { syncDraft } from '@/lib/draft-sync';
import { toastError } from '@/lib/toast-error';
import type { SessionState } from './collab-session';
import { CommentsPanel } from './comments-panel';
import { DocumentEditor } from './document-editor';
import { ShareDialog } from './share-dialog';
import { levelNotice } from './sharing-logic';
import { useCollabSession } from './use-collab-session';
import { useDocument, useDocumentMutations } from './use-documents';
import { VersionHistory } from './version-history';

/** "Saved", "Saving…", "Offline…": the honest state of this person's changes. */
export function saveStatusText(state: SessionState, editable: boolean): string {
  if (state.status === 'denied') return 'No access';
  if (state.status === 'offline')
    return 'Offline: your changes are kept and will sync when you are back';
  if (state.status === 'connecting' && !state.synced) return 'Connecting…';
  if (!editable) return 'View only';
  return state.unsynced > 0 ? 'Saving…' : 'All changes saved';
}

function NotFound({ basePath }: { basePath: string }) {
  return (
    <div className="py-20 text-center">
      <h1 className="text-xl font-semibold">Document not found</h1>
      <p className="text-muted-foreground mt-1 text-sm">
        It may have been deleted, or you may not have access to it.
      </p>
      <Button asChild className="mt-4">
        <Link to={`${basePath}/documents`}>Back to documents</Link>
      </Button>
    </div>
  );
}

function Loaded({ documentId }: { documentId: string }) {
  const { org, basePath, role, can } = useOrg();
  const { session, state } = useCollabSession(org.id, documentId);
  const me = useUser();
  const navigate = useNavigate();
  const { data: doc } = useDocument(org.id, documentId);
  const { rename, remove } = useDocumentMutations(org.id);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [showComments, setShowComments] = useState(false);
  const [title, setTitle] = useState(doc?.title ?? '');
  const [seenTitle, setSeenTitle] = useState(doc?.title ?? '');
  if (doc && seenTitle !== doc.title) {
    setSeenTitle(doc.title);
    setTitle(syncDraft(title, seenTitle, doc.title).draft);
  }
  if (!doc) return null;

  // myLevel comes from the server (organization role + sharing); buttons here are a convenience only.
  const canWrite = can(Permission.CONTENT_WRITE) && !doc.readOnly && doc.myLevel === 'EDIT';
  const notice = levelNotice(doc.myLevel, doc.readOnly);
  const editable =
    canWrite && !state.readOnly && state.status !== 'denied' && state.problem === 'none';
  const canDelete =
    canWrite && (doc.createdBy.id === me.id || roleHasPermission(role, Permission.PROJECT_MANAGE));

  return (
    <>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <Link
            to={`${basePath}/documents`}
            className="text-muted-foreground hover:text-foreground mb-2 inline-flex items-center gap-1 text-sm"
          >
            <ArrowLeft className="size-3.5" aria-hidden /> Documents
          </Link>
          <Input
            value={title}
            disabled={!canWrite}
            aria-label="Document title"
            maxLength={200}
            className="h-auto border-transparent px-0 text-2xl font-semibold shadow-none focus-visible:border-input focus-visible:px-3"
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => {
              const next = title.trim();
              if (!next) return setTitle(doc.title);
              if (next !== doc.title)
                rename.mutate({ id: doc.id, title: next }, { onError: toastError });
            }}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          />
          <p className="text-muted-foreground mt-1 flex flex-wrap items-center gap-2 text-sm">
            {doc.project && <Badge variant="secondary">{doc.project.key}</Badge>}
            {doc.restricted && (
              <Badge variant="outline">
                <Lock aria-hidden /> Restricted
              </Badge>
            )}
            <span>by {doc.createdBy.name}</span>
            <span aria-hidden>·</span>
            <span role="status">{saveStatusText(state, editable)}</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <PresenceAvatars
            users={state.peers.map((p) => ({
              id: p.id,
              name: p.name,
              avatarUrl: null,
              taskId: null,
            }))}
          />
          <Button
            variant={showComments ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={showComments}
            onClick={() => setShowComments((v) => !v)}
          >
            <MessageSquare aria-hidden />
            Comments
          </Button>
          {doc.canShare && (
            <Button variant="outline" size="sm" onClick={() => setSharing(true)}>
              <Share2 aria-hidden />
              Share
            </Button>
          )}
          <VersionHistory
            orgId={org.id}
            documentId={doc.id}
            session={session}
            canWrite={editable}
          />
          {canDelete && (
            <Button
              variant="outline"
              size="icon"
              aria-label="Delete document"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 />
            </Button>
          )}
        </div>
      </div>

      {doc.readOnly && (
        <p
          role="status"
          className="mb-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900"
        >
          This document belongs to an archived project and is read-only.
        </p>
      )}
      {notice && (
        <p role="status" className="bg-muted mb-3 rounded-lg border px-4 py-2 text-sm">
          {notice}
        </p>
      )}
      {state.problem === 'too_large' && (
        <p
          role="alert"
          className="text-destructive mb-3 rounded-lg border border-red-300 bg-red-50 px-4 py-2 text-sm"
        >
          This document has become too large to save. The last saved copy is kept. Remove some
          content, then reload the page.
        </p>
      )}
      {state.status === 'denied' ? (
        <NotFound basePath={basePath} />
      ) : (
        <div className={showComments ? 'grid gap-4 lg:grid-cols-[1fr_20rem]' : undefined}>
          {session ? (
            <DocumentEditor
              session={session}
              editable={editable}
              user={{ id: me.id, name: me.name }}
            />
          ) : (
            <Skeleton className="h-96 w-full" />
          )}
          {showComments && <CommentsPanel doc={doc} />}
        </div>
      )}
      {doc.canShare && <ShareDialog doc={doc} open={sharing} onOpenChange={setSharing} />}

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete “${doc.title}”?`}
        description="The document disappears for everyone. This cannot be undone from the app."
        confirmLabel="Delete document"
        destructive
        pending={remove.isPending}
        onConfirm={() =>
          remove.mutate(doc.id, {
            onSuccess: () => {
              toast.success('Document deleted');
              void navigate(`${basePath}/documents`);
            },
            onError: toastError,
          })
        }
      />
    </>
  );
}

export function DocumentPage() {
  const { docId = '' } = useParams();
  const { org, basePath } = useOrg();
  const { isPending, error } = useDocument(org.id, docId);

  if (isPending) {
    return (
      <div className="flex justify-center py-20" role="status">
        <Loader2 className="text-muted-foreground size-6 animate-spin" aria-hidden />
        <span className="sr-only">Loading document…</span>
      </div>
    );
  }
  if (error) {
    const missing = error instanceof ApiError && (error.status === 404 || error.status === 400);
    return missing ? (
      <NotFound basePath={basePath} />
    ) : (
      <p className="py-20 text-center">Could not load the document.</p>
    );
  }
  return <Loaded documentId={docId} />;
}
