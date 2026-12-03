import { useQueryClient } from '@tanstack/react-query';
import { History, Loader2, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { formatBytes, type DocumentVersionDto } from '@worksync/shared';
import { relativeTime } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import type { CollabSession } from './collab-session';
import { documentsApi } from './documents-api';
import { base64ToBytes, restoreSnapshot } from './restore';
import { dk, useDocumentVersions } from './use-documents';

/** Saved versions of a document: save one by hand, or put an older one back. */
export function VersionHistory({
  orgId,
  documentId,
  session,
  canWrite,
}: {
  orgId: string;
  documentId: string;
  session: CollabSession | undefined;
  canWrite: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState<DocumentVersionDto | null>(null);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const { data: versions, isPending, isError } = useDocumentVersions(orgId, documentId, open);

  const refresh = () => qc.invalidateQueries({ queryKey: dk.versions(orgId, documentId) });

  async function saveNow() {
    if (!session) return;
    setSaving(true);
    try {
      await session.saveVersion(label.trim() || undefined);
      setLabel('');
      toast.success('Version saved');
      await refresh();
    } catch (error) {
      toastError(error);
    } finally {
      setSaving(false);
    }
  }

  async function restore(version: DocumentVersionDto) {
    if (!session) return;
    setBusy(true);
    try {
      const snapshot = base64ToBytes(
        await documentsApi.versionSnapshot(orgId, documentId, version.id),
      );
      // Keep what is there now, so the restore itself can be undone. (Best effort.)
      await session.saveVersion('Before restore').catch(() => undefined);
      restoreSnapshot(session.ydoc, snapshot);
      toast.success('Version restored');
      setRestoring(null);
      setOpen(false);
      await refresh();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="outline" size="sm">
          <History /> History
        </Button>
      </SheetTrigger>
      <SheetContent side="right" className="w-full gap-0 sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Version history</SheetTitle>
          <SheetDescription>
            Versions are saved automatically while people edit, and you can save one yourself.
          </SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
          {canWrite && (
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void saveNow();
              }}
            >
              <Input
                aria-label="Version name"
                placeholder="Name this version (optional)"
                value={label}
                maxLength={100}
                onChange={(e) => setLabel(e.target.value)}
              />
              <Button type="submit" disabled={saving || !session}>
                {saving && <Loader2 className="animate-spin" aria-hidden />} Save
              </Button>
            </form>
          )}
          {isPending ? (
            <Skeleton className="h-24 w-full" />
          ) : isError ? (
            <p className="text-destructive text-sm">Could not load the history.</p>
          ) : versions.length === 0 ? (
            <p className="text-muted-foreground text-sm">No versions yet.</p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {versions.map((v) => (
                <li key={v.id} className="flex items-center gap-2 px-3 py-2.5 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{v.label ?? 'Automatic version'}</p>
                    <p className="text-muted-foreground text-xs">
                      {relativeTime(v.createdAt)} · {v.createdBy?.name ?? 'autosave'} ·{' '}
                      {formatBytes(v.sizeBytes)}
                    </p>
                  </div>
                  {canWrite && (
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Restore ${v.label ?? 'automatic version'} from ${relativeTime(v.createdAt)}`}
                      onClick={() => setRestoring(v)}
                    >
                      <RotateCcw /> Restore
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <ConfirmDialog
          open={restoring !== null}
          onOpenChange={(o) => !o && setRestoring(null)}
          title="Restore this version?"
          description="The document goes back to this version for everyone. What is there now is saved as a version first, so you can come back to it."
          confirmLabel="Restore"
          pending={busy}
          onConfirm={() => restoring && void restore(restoring)}
        />
      </SheetContent>
    </Sheet>
  );
}
