import {
  DOCUMENT_COMMENT_MAX,
  Permission,
  type DocumentCommentDto,
  type DocumentDto,
} from '@worksync/shared';
import { Check, Loader2, Pencil, RotateCcw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { UserAvatar } from '@/features/chat/user-avatar';
import { useOrg } from '@/features/organizations/org-context';
import { relativeTime } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import { useDocumentComments, useSharingMutations } from './use-documents';

function CommentItem({
  comment,
  canResolve,
  docId,
}: {
  comment: DocumentCommentDto;
  /** The caller may comment on this document, so they may also resolve and reopen threads. */
  canResolve: boolean;
  docId: string;
}) {
  const { org } = useOrg();
  const { updateComment, removeComment } = useSharingMutations(org.id, docId);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  function save() {
    const body = draft.trim();
    if (!body || body === comment.body) return setEditing(false);
    updateComment.mutate(
      { commentId: comment.id, body },
      { onSuccess: () => setEditing(false), onError: toastError },
    );
  }

  return (
    <li className={comment.resolved ? 'opacity-60' : undefined}>
      <div className="flex gap-2">
        <UserAvatar name={comment.author.name} size="sm" />
        <div className="min-w-0 flex-1">
          <p className="text-sm">
            <span className="font-medium">{comment.author.name}</span>{' '}
            <span className="text-muted-foreground text-xs">
              {relativeTime(comment.createdAt)}
              {comment.editedAt && ' · edited'}
              {comment.resolved && ' · resolved'}
            </span>
          </p>
          {editing ? (
            <div className="mt-1 space-y-2">
              <Textarea
                aria-label="Edit comment"
                value={draft}
                maxLength={DOCUMENT_COMMENT_MAX}
                onChange={(e) => setDraft(e.target.value)}
                rows={3}
              />
              <div className="flex gap-2">
                <Button size="sm" onClick={save} disabled={updateComment.isPending}>
                  Save
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            // Plain text only: React escapes it, so a comment can never run code.
            <p className="text-sm break-words whitespace-pre-wrap">{comment.body}</p>
          )}
          {!editing && (
            <div className="mt-1 flex gap-1">
              {canResolve && (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={updateComment.isPending}
                  onClick={() =>
                    updateComment.mutate(
                      { commentId: comment.id, resolved: !comment.resolved },
                      { onError: toastError },
                    )
                  }
                >
                  {comment.resolved ? <RotateCcw aria-hidden /> : <Check aria-hidden />}
                  {comment.resolved ? 'Reopen' : 'Resolve'}
                </Button>
              )}
              {comment.canEdit && (
                <Button
                  variant="ghost"
                  size="xs"
                  aria-label="Edit comment"
                  onClick={() => {
                    setDraft(comment.body);
                    setEditing(true);
                  }}
                >
                  <Pencil aria-hidden />
                  Edit
                </Button>
              )}
              {comment.canDelete && (
                <Button
                  variant="ghost"
                  size="xs"
                  aria-label="Delete comment"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 aria-hidden />
                  Delete
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this comment?"
        description="It disappears for everyone."
        confirmLabel="Delete"
        destructive
        pending={removeComment.isPending}
        onConfirm={() =>
          removeComment.mutate(comment.id, {
            onSuccess: () => setConfirmDelete(false),
            onError: toastError,
          })
        }
      />
    </li>
  );
}

/** The conversation about the whole document. Reading needs access to the document; writing needs comment rights. */
export function CommentsPanel({ doc }: { doc: DocumentDto }) {
  const { org, can } = useOrg();
  const { data: comments, isPending, isError } = useDocumentComments(org.id, doc.id);
  const { addComment } = useSharingMutations(org.id, doc.id);
  const [text, setText] = useState('');
  const [showResolved, setShowResolved] = useState(false);

  const canComment = doc.myLevel !== 'VIEW' && !doc.readOnly && can(Permission.CONTENT_WRITE);
  const open = (comments ?? []).filter((c) => !c.resolved);
  const resolved = (comments ?? []).filter((c) => c.resolved);
  const shown = showResolved ? (comments ?? []) : open;

  function send() {
    const body = text.trim();
    if (!body || addComment.isPending) return;
    addComment.mutate(body, { onSuccess: () => setText(''), onError: toastError });
  }

  return (
    <aside aria-label="Comments" className="flex flex-col gap-3 rounded-xl border p-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">Comments</h2>
        {resolved.length > 0 && (
          <Button variant="ghost" size="xs" onClick={() => setShowResolved((v) => !v)}>
            {showResolved ? 'Hide' : 'Show'} resolved ({resolved.length})
          </Button>
        )}
      </div>

      {isPending ? (
        <Skeleton className="h-16 w-full" />
      ) : isError ? (
        <p className="text-muted-foreground text-sm">Comments could not be loaded.</p>
      ) : shown.length === 0 ? (
        <p className="text-muted-foreground text-sm">No comments yet.</p>
      ) : (
        <ul className="max-h-[28rem] space-y-4 overflow-y-auto">
          {shown.map((c) => (
            <CommentItem key={c.id} comment={c} docId={doc.id} canResolve={canComment} />
          ))}
        </ul>
      )}

      {canComment ? (
        <div className="space-y-2 border-t pt-3">
          <Textarea
            aria-label="Write a comment"
            placeholder="Write a comment…"
            value={text}
            maxLength={DOCUMENT_COMMENT_MAX}
            rows={3}
            onChange={(e) => setText(e.target.value)}
          />
          <Button size="sm" disabled={!text.trim() || addComment.isPending} onClick={send}>
            {addComment.isPending && <Loader2 className="animate-spin" aria-hidden />}
            Comment
          </Button>
        </div>
      ) : (
        <p className="text-muted-foreground border-t pt-3 text-xs">
          {doc.readOnly
            ? 'This document is read-only, so comments are closed.'
            : 'You can read the comments but not add to them.'}
        </p>
      )}
    </aside>
  );
}
