import {
  ATTACHMENT_EXTENSIONS,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_PER_TASK,
  checkFileBeforeUpload,
  formatBytes,
  type AttachmentDto,
} from '@worksync/shared';
import { FileArchive, FileImage, FileText, Loader2, Paperclip, Trash2, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Button } from '@/components/ui/button';
import { relativeTime } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import { cn } from '@/lib/utils';
import { tasksApi } from './projects-api';
import { useTaskMutations } from './use-projects';

function FileIcon({ mimeType }: { mimeType: string }) {
  const cls = 'text-muted-foreground size-4 shrink-0';
  if (mimeType.startsWith('image/')) return <FileImage className={cls} aria-hidden />;
  if (mimeType.includes('zip') || mimeType.includes('officedocument'))
    return <FileArchive className={cls} aria-hidden />;
  return <FileText className={cls} aria-hidden />;
}

/** Saves a downloaded file under its proper name (done via fetch so an expired session refreshes first). */
async function saveFile(orgId: string, taskId: string, attachment: AttachmentDto) {
  const blob = await tasksApi.downloadAttachment(orgId, taskId, attachment.id);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = attachment.fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function AttachmentsSection({
  orgId,
  taskId,
  attachments,
  canWrite,
  isManager,
  currentUserId,
}: {
  orgId: string;
  taskId: string;
  attachments: AttachmentDto[];
  canWrite: boolean;
  isManager: boolean;
  currentUserId: string;
}) {
  const { uploadAttachment, deleteAttachment } = useTaskMutations(orgId);
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [toDelete, setToDelete] = useState<AttachmentDto | null>(null);
  const full = attachments.length >= ATTACHMENT_MAX_PER_TASK;

  async function uploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    for (const file of list) {
      // Quick checks here for a friendly message; the server checks everything again.
      const problem = checkFileBeforeUpload(file);
      if (problem) {
        toast.error(`${file.name}: ${problem}`);
        continue;
      }
      setUploading((n) => n + 1);
      try {
        await uploadAttachment.mutateAsync({ id: taskId, file });
        toast.success(`${file.name} attached`);
      } catch (error) {
        toastError(error); // for example "The file’s content does not match its extension"
      } finally {
        setUploading((n) => n - 1);
      }
    }
  }

  return (
    <section aria-label="Attachments">
      <h3 className="mb-1.5 text-sm font-medium">
        Attachments{' '}
        <span className="text-muted-foreground font-normal">
          ({attachments.length}/{ATTACHMENT_MAX_PER_TASK})
        </span>
      </h3>

      {attachments.length === 0 ? (
        <p className="text-muted-foreground text-sm">No files attached.</p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {attachments.map((a) => (
            <li key={a.id} className="flex items-center gap-2 px-3 py-2 text-sm">
              <FileIcon mimeType={a.mimeType} />
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left hover:underline"
                title={`Download ${a.fileName}`}
                onClick={() => saveFile(orgId, taskId, a).catch(toastError)}
              >
                {a.fileName}
              </button>
              <span className="text-muted-foreground hidden shrink-0 text-xs sm:inline">
                {formatBytes(a.sizeBytes)} · {a.uploadedBy.name} · {relativeTime(a.createdAt)}
              </span>
              {canWrite && (a.uploadedBy.id === currentUserId || isManager) && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Delete ${a.fileName}`}
                  onClick={() => setToDelete(a)}
                >
                  <Trash2 />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {canWrite && (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (!full) void uploadFiles(e.dataTransfer.files);
          }}
          className={cn(
            'mt-2 flex flex-wrap items-center gap-3 rounded-lg border border-dashed px-3 py-3 text-sm',
            dragging && 'border-primary bg-accent/40',
          )}
        >
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            aria-label="Choose files to attach"
            accept={ATTACHMENT_EXTENSIONS.map((e) => `.${e}`).join(',')}
            onChange={(e) => {
              if (e.target.files) void uploadFiles(e.target.files);
              e.target.value = ''; // allow choosing the same file again
            }}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={full || uploading > 0}
            onClick={() => inputRef.current?.click()}
          >
            {uploading > 0 ? <Loader2 className="animate-spin" aria-hidden /> : <Upload />}
            {uploading > 0 ? 'Uploading…' : 'Attach file'}
          </Button>
          <p className="text-muted-foreground text-xs">
            {full ? (
              'This task has reached the limit of attached files.'
            ) : (
              <>
                <Paperclip className="mr-1 inline size-3" aria-hidden />
                or drop files here · up to {formatBytes(ATTACHMENT_MAX_BYTES)} each ·{' '}
                {ATTACHMENT_EXTENSIONS.join(', ')}
              </>
            )}
          </p>
        </div>
      )}

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => !open && setToDelete(null)}
        title={`Delete ${toDelete?.fileName ?? 'file'}?`}
        description="The file is removed from the task and from storage. This cannot be undone."
        confirmLabel="Delete file"
        destructive
        pending={deleteAttachment.isPending}
        onConfirm={() =>
          toDelete &&
          deleteAttachment.mutate(
            { id: taskId, attachmentId: toDelete.id },
            {
              onSuccess: () => {
                toast.success('File deleted');
                setToDelete(null);
              },
              onError: toastError,
            },
          )
        }
      />
    </section>
  );
}
