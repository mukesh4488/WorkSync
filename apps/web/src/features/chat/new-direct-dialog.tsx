import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useUser } from '@/features/auth/use-auth';
import { useOrg } from '@/features/organizations/org-context';
import { useMembers } from '@/features/organizations/use-organizations';
import { toastError } from '@/lib/toast-error';
import { useChatLive } from './chat-live-context';
import { useChatMutations } from './use-chat';
import { UserAvatar } from './user-avatar';

/** Pick a person to message. Opens the existing conversation if there already is one. */
export function NewDirectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { org, basePath } = useOrg();
  const me = useUser().id;
  const { data: members } = useMembers(org.id);
  const { openDirect } = useChatMutations(org.id);
  const { online } = useChatLive();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');

  const matches = (members ?? [])
    .filter((m) => m.userId !== me)
    .filter((m) => m.name.toLowerCase().includes(search.trim().toLowerCase()));

  function start(userId: string) {
    openDirect.mutate(userId, {
      onSuccess: (channel) => {
        onOpenChange(false);
        setSearch('');
        void navigate(`${basePath}/messages/${channel.id}`);
      },
      onError: toastError,
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New message</DialogTitle>
          <DialogDescription>Start a private conversation with one person.</DialogDescription>
        </DialogHeader>
        <Input
          aria-label="Search people"
          placeholder="Search people"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          autoFocus
        />
        <ul className="max-h-72 space-y-1 overflow-y-auto" aria-label="People">
          {matches.map((m) => (
            <li key={m.userId}>
              <button
                type="button"
                className="hover:bg-accent flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm disabled:opacity-50"
                disabled={openDirect.isPending}
                onClick={() => start(m.userId)}
              >
                <UserAvatar name={m.name} online={online.has(m.userId)} />
                <span className="font-medium">{m.name}</span>
              </button>
            </li>
          ))}
          {matches.length === 0 && (
            <li className="text-muted-foreground px-2 py-4 text-center text-sm">
              Nobody matches “{search}”.
            </li>
          )}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
