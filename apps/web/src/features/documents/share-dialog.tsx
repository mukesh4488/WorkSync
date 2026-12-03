import type { DocumentDto, DocumentGrant } from '@worksync/shared';
import { Lock, UserMinus } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { Skeleton } from '@/components/ui/skeleton';
import { UserAvatar } from '@/features/chat/user-avatar';
import { useOrg } from '@/features/organizations/org-context';
import { useMembers } from '@/features/organizations/use-organizations';
import { toastError } from '@/lib/toast-error';
import { LEVEL_LABELS, levelsFor, shareCandidates } from './sharing-logic';
import { useDocumentGrants, useSharingMutations } from './use-documents';

function LevelSelect({
  value,
  levels,
  onChange,
  label,
  disabled,
}: {
  value: DocumentGrant;
  levels: DocumentGrant[];
  onChange: (level: DocumentGrant) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as DocumentGrant)} disabled={disabled}>
      <SelectTrigger size="sm" className="w-36" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {levels.map((level) => (
          <SelectItem key={level} value={level}>
            {LEVEL_LABELS[level]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Who can open this document. Only shown to the people who may change it (the server checks again).
 * "Restricted" hides the document from everyone except its author, organization Owners/Admins and
 * the people listed here.
 */
export function ShareDialog({
  doc,
  open,
  onOpenChange,
}: {
  doc: DocumentDto;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { org } = useOrg();
  const { data: grants, isPending } = useDocumentGrants(org.id, doc.id, open && doc.canShare);
  const { data: members } = useMembers(org.id);
  const { setRestricted, share, unshare } = useSharingMutations(org.id, doc.id);
  const [personId, setPersonId] = useState('');
  const [level, setLevel] = useState<DocumentGrant>('VIEW');

  const candidates = shareCandidates(members ?? [], grants ?? [], doc.createdBy.id);
  const person = candidates.find((m) => m.userId === personId);
  const allowed = person ? levelsFor(person) : (['VIEW', 'COMMENT', 'EDIT'] as DocumentGrant[]);
  const effectiveLevel = allowed.includes(level) ? level : (allowed[allowed.length - 1] ?? 'VIEW');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Share “{doc.title}”</DialogTitle>
          <DialogDescription>
            Choose who can open this document. Organization owners and admins can always open it.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-start gap-3 rounded-lg border p-3">
          <Checkbox
            id="doc-restricted"
            checked={doc.restricted}
            disabled={setRestricted.isPending}
            onCheckedChange={(checked) =>
              setRestricted.mutate(checked === true, { onError: toastError })
            }
          />
          <div className="space-y-0.5">
            <Label htmlFor="doc-restricted" className="font-medium">
              Restricted
            </Label>
            <p className="text-muted-foreground text-sm">
              {doc.restricted
                ? 'Only you, organization owners and admins, and the people below can open this document. Everyone else cannot see that it exists.'
                : 'Everyone in the organization can open this document. Turn on “Restricted” to choose who can.'}
            </p>
          </div>
        </div>

        {doc.restricted && (
          <>
            <section aria-label="People with access" className="space-y-2">
              <h3 className="text-sm font-medium">People with access</h3>
              <ul className="space-y-1">
                <li className="flex items-center gap-3 text-sm">
                  <UserAvatar name={doc.createdBy.name} size="sm" />
                  <span className="flex-1 truncate">{doc.createdBy.name}</span>
                  <span className="text-muted-foreground text-xs">Author</span>
                </li>
                {isPending && <Skeleton className="h-8 w-full" />}
                {(grants ?? []).map((g) => {
                  const member = members?.find((m) => m.userId === g.user.id);
                  return (
                    <li key={g.user.id} className="flex items-center gap-3 text-sm">
                      <UserAvatar name={g.user.name} size="sm" />
                      <span className="flex-1 truncate">{g.user.name}</span>
                      <LevelSelect
                        value={g.level}
                        levels={member ? levelsFor(member) : ['VIEW', 'COMMENT', 'EDIT']}
                        label={`Access for ${g.user.name}`}
                        disabled={share.isPending}
                        onChange={(next) =>
                          share.mutate({ userId: g.user.id, level: next }, { onError: toastError })
                        }
                      />
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Remove ${g.user.name}`}
                        disabled={unshare.isPending}
                        onClick={() => unshare.mutate(g.user.id, { onError: toastError })}
                      >
                        <UserMinus aria-hidden />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </section>

            <section aria-label="Add a person" className="space-y-2">
              <h3 className="text-sm font-medium">Add a person</h3>
              {candidates.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  Everyone who can be added already has access.
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Select value={personId} onValueChange={setPersonId}>
                    <SelectTrigger size="sm" className="w-48" aria-label="Person to add">
                      <SelectValue placeholder="Choose a person" />
                    </SelectTrigger>
                    <SelectContent>
                      {candidates.map((m) => (
                        <SelectItem key={m.userId} value={m.userId}>
                          {m.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <LevelSelect
                    value={effectiveLevel}
                    levels={allowed}
                    label="Access level"
                    onChange={setLevel}
                  />
                  <Button
                    size="sm"
                    disabled={!personId || share.isPending}
                    onClick={() =>
                      share.mutate(
                        { userId: personId, level: effectiveLevel },
                        {
                          onSuccess: () => {
                            setPersonId('');
                            toast.success('Access given');
                          },
                          onError: toastError,
                        },
                      )
                    }
                  >
                    <Lock aria-hidden />
                    Give access
                  </Button>
                </div>
              )}
            </section>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
