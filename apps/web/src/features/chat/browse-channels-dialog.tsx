import { Permission } from '@worksync/shared';
import { Hash } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { toastError } from '@/lib/toast-error';
import { useChannels, useChatMutations } from './use-chat';

/** Public channels you have not joined. You can read them first, or join straight away. */
export function BrowseChannelsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { org, basePath, can } = useOrg();
  const { data, isPending } = useChannels(org.id, 'browse', open);
  const { join } = useChatMutations(org.id);
  const navigate = useNavigate();
  const canJoin = can(Permission.CONTENT_WRITE);

  function open_(id: string) {
    onOpenChange(false);
    void navigate(`${basePath}/messages/${id}`);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Browse channels</DialogTitle>
          <DialogDescription>Public channels you have not joined yet.</DialogDescription>
        </DialogHeader>
        {isPending ? (
          <Skeleton className="h-20 w-full" />
        ) : data && data.length > 0 ? (
          <ul className="max-h-80 space-y-2 overflow-y-auto" aria-label="Public channels">
            {data.map((channel) => (
              <li key={channel.id} className="flex items-center gap-3 rounded-md border p-3">
                <Hash className="text-muted-foreground size-4 shrink-0" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{channel.name}</p>
                  <p className="text-muted-foreground truncate text-xs">
                    {channel.description || `${channel.memberCount} members`}
                  </p>
                </div>
                <Button variant="outline" size="sm" onClick={() => open_(channel.id)}>
                  View
                </Button>
                {canJoin && (
                  <Button
                    size="sm"
                    disabled={join.isPending}
                    onClick={() =>
                      join.mutate(channel.id, {
                        onSuccess: () => open_(channel.id),
                        onError: toastError,
                      })
                    }
                  >
                    Join
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground py-6 text-center text-sm">
            You have joined every public channel.
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
