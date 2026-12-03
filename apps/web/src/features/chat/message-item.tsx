import { MESSAGE_BODY_MAX, type ChannelDto, type MessageDto } from '@worksync/shared';
import { MessageSquare, Pencil, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { cn } from '@/lib/utils';
import { splitMentions } from './chat-logic';
import { UserAvatar } from './user-avatar';

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** The text of a message. Always plain text (React escapes it); only @mentions get a highlight. */
export function MessageBody({ body, mentionNames }: { body: string; mentionNames: string[] }) {
  return (
    <p className="text-sm break-words whitespace-pre-wrap">
      {splitMentions(body, mentionNames).map((part, i) =>
        part.mention ? (
          <span key={i} className="bg-primary/10 text-primary rounded px-0.5 font-medium">
            {part.text}
          </span>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </p>
  );
}

/**
 * One message. The buttons shown are a convenience (the server decides who may edit or delete):
 * only the author edits; the author, the channel owner or (public channels) an admin delete.
 */
export function MessageItem({
  message,
  showHeader,
  channel,
  meId,
  canModeratePublic,
  mentionNames,
  online,
  saving,
  onOpenThread,
  onEdit,
  onDelete,
}: {
  message: MessageDto;
  showHeader: boolean;
  channel: ChannelDto;
  meId: string;
  /** The viewer is an organization Owner or Admin. */
  canModeratePublic: boolean;
  /** Names of the people mentioned in this message, for highlighting. */
  mentionNames: string[];
  online?: boolean;
  saving: boolean;
  /** Missing inside a thread (threads are one level deep). */
  onOpenThread?: (message: MessageDto) => void;
  onEdit: (message: MessageDto, body: string) => Promise<boolean>;
  onDelete: (message: MessageDto) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  const isAuthor = message.author.id === meId;
  const canEdit = !message.deleted && isAuthor && channel.canPost;
  const mayWrite = channel.canPost || (channel.type === 'PUBLIC' && canModeratePublic);
  const canDelete =
    !message.deleted &&
    mayWrite &&
    (isAuthor || channel.role === 'OWNER' || (channel.type === 'PUBLIC' && canModeratePublic));

  async function save() {
    const body = draft.trim();
    if (!body || body === message.body) {
      setEditing(false);
      return;
    }
    if (await onEdit(message, body)) setEditing(false);
  }

  return (
    <li
      className={cn(
        'group hover:bg-muted/40 focus-within:bg-muted/40 relative flex gap-3 rounded-md px-2 py-0.5',
        showHeader && 'mt-3',
      )}
    >
      <div className="w-8 shrink-0 pt-0.5">
        {showHeader && <UserAvatar name={message.author.name} online={online} />}
      </div>
      <div className="min-w-0 flex-1">
        {showHeader && (
          <p className="flex items-baseline gap-2">
            <span className="text-sm font-semibold">{message.author.name}</span>
            <time dateTime={message.createdAt} className="text-muted-foreground text-xs">
              {time(message.createdAt)}
            </time>
          </p>
        )}

        {message.deleted ? (
          <p className="text-muted-foreground text-sm italic">This message was deleted</p>
        ) : editing ? (
          <div className="mt-1 space-y-2">
            <Textarea
              aria-label="Edit message"
              value={draft}
              autoFocus
              maxLength={MESSAGE_BODY_MAX}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setEditing(false);
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void save();
              }}
            />
            <div className="flex gap-2">
              <Button size="sm" onClick={() => void save()} disabled={saving || !draft.trim()}>
                Save
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <span className="text-muted-foreground self-center text-xs">
                Esc to cancel · Ctrl+Enter to save
              </span>
            </div>
          </div>
        ) : (
          <div className="flex items-baseline gap-2">
            <MessageBody body={message.body} mentionNames={mentionNames} />
            {message.editedAt && (
              <span className="text-muted-foreground text-xs" title="This message was edited">
                (edited)
              </span>
            )}
          </div>
        )}

        {onOpenThread && message.replyCount > 0 && (
          <button
            type="button"
            className="text-primary mt-1 text-xs font-medium hover:underline"
            onClick={() => onOpenThread(message)}
          >
            {message.replyCount} {message.replyCount === 1 ? 'reply' : 'replies'}
          </button>
        )}
      </div>

      {!editing && !message.deleted && (
        <div className="bg-background absolute -top-3 right-2 hidden items-center rounded-md border shadow-xs group-focus-within:flex group-hover:flex">
          {onOpenThread && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Reply in thread"
              title="Reply in thread"
              onClick={() => onOpenThread(message)}
            >
              <MessageSquare aria-hidden />
            </Button>
          )}
          {canEdit && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Edit message"
              title="Edit"
              onClick={() => {
                setDraft(message.body);
                setEditing(true);
              }}
            >
              <Pencil aria-hidden />
            </Button>
          )}
          {canDelete && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Delete message"
              title="Delete"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 aria-hidden />
            </Button>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this message?"
        description="The text is erased for everyone and cannot be recovered."
        confirmLabel="Delete"
        destructive
        pending={saving}
        onConfirm={() => {
          void onDelete(message).finally(() => setConfirmDelete(false));
        }}
      />
    </li>
  );
}
