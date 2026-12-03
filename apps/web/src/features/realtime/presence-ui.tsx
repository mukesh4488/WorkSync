import type { PresenceUser } from '@worksync/shared';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { RealtimeStatus } from './realtime-context';

const MAX_SHOWN = 4;

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('');
}

/** Small round faces of the other people looking at this project right now. */
export function PresenceAvatars({ users }: { users: PresenceUser[] }) {
  if (users.length === 0) return null;
  const shown = users.slice(0, MAX_SHOWN);
  const extra = users.length - shown.length;
  const names = users.map((u) => u.name).join(', ');
  return (
    <div role="group" aria-label={`Also here: ${names}`} className="flex items-center -space-x-2">
      {shown.map((user) => (
        <Tooltip key={user.id}>
          <TooltipTrigger asChild>
            <Avatar className="ring-background size-7 ring-2">
              <AvatarFallback className="text-xs">{initials(user.name)}</AvatarFallback>
            </Avatar>
          </TooltipTrigger>
          <TooltipContent>{user.name} is here</TooltipContent>
        </Tooltip>
      ))}
      {extra > 0 && (
        <span className="bg-muted ring-background flex size-7 items-center justify-center rounded-full text-xs ring-2">
          +{extra}
        </span>
      )}
    </div>
  );
}

/** "Live" when updates arrive instantly; says so honestly when the connection is down. */
export function LiveStatus({ status }: { status: RealtimeStatus }) {
  const label =
    status === 'live' ? 'Live' : status === 'connecting' ? 'Connecting…' : 'Reconnecting…';
  return (
    <span
      role="status"
      title={
        status === 'live'
          ? 'Changes made by others appear instantly'
          : 'Live updates are paused; the page refreshes when you act or reconnect'
      }
      className="text-muted-foreground flex items-center gap-1.5 text-xs"
    >
      <span
        aria-hidden
        className={cn(
          'size-2 rounded-full',
          status === 'live' ? 'bg-emerald-500' : 'animate-pulse bg-amber-500',
        )}
      />
      {label}
    </span>
  );
}
