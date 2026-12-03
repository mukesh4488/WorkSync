import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { cn } from '@/lib/utils';

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('');
}

/** A person's round initials, with a green dot when they are online. */
export function UserAvatar({
  name,
  online,
  size = 'default',
  className,
}: {
  name: string;
  /** Leave undefined to show no status dot at all. */
  online?: boolean;
  size?: 'default' | 'sm' | 'lg';
  className?: string;
}) {
  return (
    <span className={cn('relative inline-flex shrink-0', className)}>
      <Avatar size={size}>
        <AvatarFallback className="text-xs">{initials(name)}</AvatarFallback>
      </Avatar>
      {online !== undefined && (
        <span
          role="img"
          aria-label={online ? 'Online' : 'Offline'}
          className={cn(
            'ring-background absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2',
            online ? 'bg-emerald-500' : 'bg-muted-foreground/40',
          )}
        />
      )}
    </span>
  );
}
