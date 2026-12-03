import { CHANNEL_DESCRIPTION_MAX, CHANNEL_NAME_MAX } from '@worksync/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Field } from '@/components/forms/field';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { useUser } from '@/features/auth/use-auth';
import { useOrg } from '@/features/organizations/org-context';
import { useCurrentWorkspace } from '@/features/organizations/use-current-workspace';
import { useMembers } from '@/features/organizations/use-organizations';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useChatMutations } from './use-chat';

const KINDS = [
  { value: 'PUBLIC', label: 'Public', hint: 'Anyone in the organization can read it and join.' },
  { value: 'PRIVATE', label: 'Private', hint: 'Only the people you add can see it exists.' },
] as const;

export function NewChannelDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { org, basePath } = useOrg();
  const me = useUser().id;
  const { current } = useCurrentWorkspace(org.id);
  const { data: members } = useMembers(org.id);
  const { createChannel } = useChatMutations(org.id);
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [type, setType] = useState<'PUBLIC' | 'PRIVATE'>('PUBLIC');
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!current) return;
    setError(null);
    createChannel.mutate(
      {
        workspaceId: current.id,
        type,
        name,
        description: description || undefined,
        memberIds: type === 'PRIVATE' ? memberIds : undefined,
      },
      {
        onSuccess: (channel) => {
          toast.success(`Created ${type === 'PRIVATE' ? 'private ' : ''}channel`);
          setName('');
          setDescription('');
          setMemberIds([]);
          setType('PUBLIC');
          onOpenChange(false);
          void navigate(`${basePath}/messages/${channel.id}`);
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
    <Dialog open={open} onOpenChange={(o) => !createChannel.isPending && onOpenChange(o)}>
      <DialogContent>
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>New channel</DialogTitle>
            <DialogDescription>
              Channels keep a topic together
              {current ? ` in the ${current.name} workspace` : ''}.
            </DialogDescription>
          </DialogHeader>

          <fieldset className="space-y-2">
            <legend className="mb-1 text-sm font-medium">Who can see it</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {KINDS.map((kind) => (
                <label
                  key={kind.value}
                  className={cn(
                    'cursor-pointer rounded-md border p-3 text-sm',
                    type === kind.value && 'border-primary bg-primary/5',
                  )}
                >
                  <input
                    type="radio"
                    name="channel-type"
                    value={kind.value}
                    checked={type === kind.value}
                    onChange={() => setType(kind.value)}
                    className="sr-only"
                  />
                  <span className="block font-medium">{kind.label}</span>
                  <span className="text-muted-foreground block text-xs">{kind.hint}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <Field
            label="Name"
            value={name}
            maxLength={CHANNEL_NAME_MAX}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. engineering"
            error={error ?? undefined}
            autoFocus
            required
          />
          <Field
            label="Description (optional)"
            value={description}
            maxLength={CHANNEL_DESCRIPTION_MAX}
            onChange={(e) => setDescription(e.target.value)}
          />

          {type === 'PRIVATE' && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Add people</legend>
              <ul className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
                {(members ?? [])
                  .filter((m) => m.userId !== me)
                  .map((m) => (
                    <li key={m.userId} className="flex items-center gap-2">
                      <Checkbox
                        id={`add-${m.userId}`}
                        checked={memberIds.includes(m.userId)}
                        onCheckedChange={(checked) =>
                          setMemberIds((ids) =>
                            checked ? [...ids, m.userId] : ids.filter((id) => id !== m.userId),
                          )
                        }
                      />
                      <Label htmlFor={`add-${m.userId}`} className="font-normal">
                        {m.name}
                      </Label>
                    </li>
                  ))}
              </ul>
            </fieldset>
          )}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim() || !current || createChannel.isPending}>
              {createChannel.isPending && <Loader2 className="animate-spin" aria-hidden />}
              Create channel
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
