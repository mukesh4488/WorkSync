import type { ActivityDto, TaskStatus } from '@worksync/shared';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { initials, relativeTime, STATUS_LABELS } from '@/lib/task-meta';

type Meta = Record<string, unknown>;
const s = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A human sentence for one activity entry. Everything comes from recorded events, nothing is invented. */
export function describeActivity(item: ActivityDto): string {
  const m = (item.metadata ?? {}) as Meta;
  const task = m.key ? `${s(m.key)} “${s(m.title)}”` : 'a task';
  switch (item.type) {
    case 'project.created':
      return 'created the project';
    case 'project.updated':
      return 'updated the project details';
    case 'project.archived':
      return 'archived the project';
    case 'project.unarchived':
      return 'restored the project from the archive';
    case 'project.member_added':
      return 'added someone to the project team';
    case 'project.member_removed':
      return 'removed someone from the project team';
    case 'task.created':
      return `created ${task}`;
    case 'subtask.created':
      return `added a subtask ${task}`;
    case 'task.status_changed':
      return `moved ${task} from ${STATUS_LABELS[m.from as TaskStatus] ?? s(m.from)} to ${STATUS_LABELS[m.to as TaskStatus] ?? s(m.to)}`;
    case 'task.completed':
      return `completed ${task}`;
    case 'task.updated':
      return `updated ${task}${Array.isArray(m.fields) ? ` (${(m.fields as string[]).join(', ')})` : ''}`;
    case 'task.assigned':
      return `assigned ${task}`;
    case 'task.deleted':
      return `deleted ${task}`;
    case 'attachment.added':
      return `attached ${s(m.fileName) ? `“${s(m.fileName)}”` : 'a file'} to ${task}`;
    case 'attachment.removed':
      return `removed ${s(m.fileName) ? `“${s(m.fileName)}”` : 'a file'} from ${task}`;
    case 'comment.added':
      return `commented on ${task}`;
    default:
      return item.type;
  }
}

export function ActivityList({ items }: { items: ActivityDto[] }) {
  if (items.length === 0)
    return <p className="text-muted-foreground text-sm">Nothing has happened yet.</p>;
  return (
    <ul className="space-y-4">
      {items.map((item) => (
        <li key={item.id} className="flex gap-3">
          <Avatar className="size-7">
            <AvatarFallback className="bg-accent text-accent-foreground text-[10px] font-semibold">
              {item.actor ? initials(item.actor.name) : '?'}
            </AvatarFallback>
          </Avatar>
          <p className="text-sm">
            <span className="font-medium">{item.actor?.name ?? 'Someone'}</span>{' '}
            {describeActivity(item)}
            <span className="text-muted-foreground"> · {relativeTime(item.createdAt)}</span>
          </p>
        </li>
      ))}
    </ul>
  );
}
