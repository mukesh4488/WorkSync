import { CHANNEL_DESCRIPTION_MAX, CHANNEL_NAME_MAX, type ChannelDto } from '@worksync/shared';
import { Loader2, UserMinus } from 'lucide-react';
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
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { useUser } from '@/features/auth/use-auth';
import { useOrg } from '@/features/organizations/org-context';
import { useMembers } from '@/features/organizations/use-organizations';
import { ApiError } from '@/lib/api';
import { toastError } from '@/lib/toast-error';
import { channelTitle } from './chat-logic';
import { useChatLive } from './chat-live-context';
import { useChannelMembers, useChatMutations } from './use-chat';
import { UserAvatar } from './user-avatar';

const KIND_LABEL = {
  PUBLIC: 'Public channel: anyone in the organization can read it and join.',
  PRIVATE: 'Private channel: only its members can see it.',
  DIRECT: 'Direct message: only the two of you.',
} as const;

/** Members, rename, add and remove people, leave, delete. Each button appears only if allowed. */
export function ChannelDetailsDialog({
  channel,
  open,
  onOpenChange,
}: {
  channel: ChannelDto;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { org, basePath } = useOrg();
  const me = useUser().id;
  const navigate = useNavigate();
  const { online } = useChatLive();
  const { data: members } = useChannelMembers(org.id, channel.id, open);
  const { data: orgMembers } = useMembers(org.id);
  const { updateChannel, addMembers, removeMember, leave, removeChannel } = useChatMutations(
    org.id,
  );

  const [name, setName] = useState(channel.name ?? '');
  const [description, setDescription] = useState(channel.description ?? '');
  const [nameError, setNameError] = useState<string | null>(null);
  const [toAdd, setToAdd] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<'leave' | 'delete' | null>(null);

  const isOwnerOfPrivate = channel.type === 'PRIVATE' && channel.role === 'OWNER';
  const inChannel = new Set((members ?? []).map((m) => m.user.id));
  const addable = (orgMembers ?? []).filter((m) => !inChannel.has(m.userId));

  function save(event: React.FormEvent) {
    event.preventDefault();
    setNameError(null);
    updateChannel.mutate(
      { id: channel.id, name, description },
      {
        onSuccess: () => toast.success('Channel updated'),
        onError: (e) =>
          e instanceof ApiError && e.status < 500
            ? setNameError(e.details?.map((d) => d.message).join(' ') || e.message)
            : toastError(e),
      },
    );
  }

  const goToMessages = () => {
    onOpenChange(false);
    void navigate(`${basePath}/messages`);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{channelTitle(channel)}</DialogTitle>
          <DialogDescription>{KIND_LABEL[channel.type]}</DialogDescription>
        </DialogHeader>

        {channel.canManage && channel.type !== 'DIRECT' && (
          <form onSubmit={save} className="space-y-3">
            <Field
              label="Name"
              value={name}
              maxLength={CHANNEL_NAME_MAX}
              onChange={(e) => setName(e.target.value)}
              error={nameError ?? undefined}
            />
            <Field
              label="Description"
              value={description}
              maxLength={CHANNEL_DESCRIPTION_MAX}
              onChange={(e) => setDescription(e.target.value)}
            />
            <Button type="submit" size="sm" disabled={!name.trim() || updateChannel.isPending}>
              {updateChannel.isPending && <Loader2 className="animate-spin" aria-hidden />}
              Save changes
            </Button>
          </form>
        )}
        {!channel.canManage && channel.description && (
          <p className="text-sm">{channel.description}</p>
        )}

        <section aria-label="Members" className="space-y-2">
          <h3 className="text-sm font-medium">
            Members ({members?.length ?? channel.memberCount})
          </h3>
          <ul className="max-h-48 space-y-1 overflow-y-auto">
            {(members ?? []).map((m) => (
              <li key={m.user.id} className="flex items-center gap-3 rounded-md px-1 py-1 text-sm">
                <UserAvatar name={m.user.name} online={online.has(m.user.id)} size="sm" />
                <span className="flex-1 truncate">
                  {m.user.name}
                  {m.user.id === me && ' (you)'}
                </span>
                {m.role === 'OWNER' && <span className="text-muted-foreground text-xs">Owner</span>}
                {isOwnerOfPrivate && m.user.id !== me && (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Remove ${m.user.name}`}
                    title="Remove from channel"
                    disabled={removeMember.isPending}
                    onClick={() =>
                      removeMember.mutate(
                        { id: channel.id, userId: m.user.id },
                        { onError: toastError },
                      )
                    }
                  >
                    <UserMinus aria-hidden />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </section>

        {isOwnerOfPrivate && addable.length > 0 && (
          <section aria-label="Add people" className="space-y-2">
            <h3 className="text-sm font-medium">Add people</h3>
            <ul className="max-h-36 space-y-1 overflow-y-auto rounded-md border p-2">
              {addable.map((m) => (
                <li key={m.userId} className="flex items-center gap-2">
                  <Checkbox
                    id={`invite-${m.userId}`}
                    checked={toAdd.includes(m.userId)}
                    onCheckedChange={(checked) =>
                      setToAdd((ids) =>
                        checked ? [...ids, m.userId] : ids.filter((id) => id !== m.userId),
                      )
                    }
                  />
                  <Label htmlFor={`invite-${m.userId}`} className="font-normal">
                    {m.name}
                  </Label>
                </li>
              ))}
            </ul>
            <Button
              size="sm"
              disabled={toAdd.length === 0 || addMembers.isPending}
              onClick={() =>
                addMembers.mutate(
                  { id: channel.id, userIds: toAdd },
                  { onSuccess: () => setToAdd([]), onError: toastError },
                )
              }
            >
              Add {toAdd.length > 0 ? toAdd.length : ''} selected
            </Button>
          </section>
        )}

        <div className="flex flex-wrap gap-2 border-t pt-4">
          {channel.isMember && channel.type !== 'DIRECT' && (
            <Button variant="outline" size="sm" onClick={() => setConfirm('leave')}>
              Leave channel
            </Button>
          )}
          {channel.canManage && channel.type !== 'DIRECT' && (
            <Button variant="destructive" size="sm" onClick={() => setConfirm('delete')}>
              Delete channel
            </Button>
          )}
        </div>

        <ConfirmDialog
          open={confirm === 'leave'}
          onOpenChange={(o) => !o && setConfirm(null)}
          title={`Leave ${channelTitle(channel)}?`}
          description={
            channel.type === 'PRIVATE'
              ? 'You will lose access. Someone has to add you again to come back.'
              : 'You can join again whenever you like.'
          }
          confirmLabel="Leave"
          pending={leave.isPending}
          onConfirm={() =>
            leave.mutate(channel.id, {
              onSuccess: () => {
                setConfirm(null);
                goToMessages();
              },
              onError: toastError,
            })
          }
        />
        <ConfirmDialog
          open={confirm === 'delete'}
          onOpenChange={(o) => !o && setConfirm(null)}
          title={`Delete ${channelTitle(channel)}?`}
          description="All its messages are deleted for everyone. This cannot be undone."
          confirmLabel="Delete channel"
          destructive
          pending={removeChannel.isPending}
          onConfirm={() =>
            removeChannel.mutate(channel.id, {
              onSuccess: () => {
                setConfirm(null);
                toast.success('Channel deleted');
                goToMessages();
              },
              onError: toastError,
            })
          }
        />
      </DialogContent>
    </Dialog>
  );
}
