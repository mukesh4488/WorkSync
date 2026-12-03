import type { LabelDto, TaskPriority, TaskStatus, TaskSummaryDto, UserRef } from '@worksync/shared';
import { isOverdue } from '@worksync/shared';
import { CalendarDays, Link2Off, ListChecks, MessageSquare, Paperclip } from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { cn } from '@/lib/utils';
import {
  formatDay,
  initials,
  PRIORITY_LABELS,
  PRIORITY_STYLE,
  STATUS_DOT,
  STATUS_LABELS,
} from '@/lib/task-meta';

export function StatusBadge({ status, className }: { status: TaskStatus; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-xs font-medium', className)}>
      <span className={cn('size-2 rounded-full', STATUS_DOT[status])} aria-hidden />
      {STATUS_LABELS[status]}
    </span>
  );
}

export function PriorityBadge({
  priority,
  className,
}: {
  priority: TaskPriority;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium',
        PRIORITY_STYLE[priority],
        className,
      )}
    >
      {PRIORITY_LABELS[priority]}
    </span>
  );
}

export function LabelChip({ label }: { label: LabelDto }) {
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs"
      style={{ borderColor: `${label.color}66`, backgroundColor: `${label.color}14` }}
    >
      <span
        className="size-1.5 rounded-full"
        style={{ backgroundColor: label.color }}
        aria-hidden
      />
      {label.name}
    </span>
  );
}

export function AssigneeStack({ users, max = 3 }: { users: UserRef[]; max?: number }) {
  if (users.length === 0) return null;
  const shown = users.slice(0, max);
  return (
    <div
      className="flex -space-x-1.5"
      aria-label={`Assigned to ${users.map((u) => u.name).join(', ')}`}
    >
      {shown.map((u) => (
        <Avatar key={u.id} className="border-background size-6 border-2" title={u.name}>
          <AvatarFallback className="bg-accent text-accent-foreground text-[10px] font-semibold">
            {initials(u.name)}
          </AvatarFallback>
        </Avatar>
      ))}
      {users.length > max && (
        <span className="bg-muted text-muted-foreground border-background flex size-6 items-center justify-center rounded-full border-2 text-[10px]">
          +{users.length - max}
        </span>
      )}
    </div>
  );
}

export function DueDate({
  task,
  className,
}: {
  task: Pick<TaskSummaryDto, 'dueDate' | 'status'>;
  className?: string;
}) {
  if (!task.dueDate) return null;
  const late = isOverdue(task);
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 text-xs',
        late ? 'font-medium text-red-600' : 'text-muted-foreground',
        className,
      )}
      title={late ? 'Overdue' : undefined}
    >
      <CalendarDays className="size-3.5" aria-hidden />
      {formatDay(task.dueDate)}
      {late && <span className="sr-only"> (overdue)</span>}
    </span>
  );
}

/** Small counters shown on cards and rows. */
export function TaskMeta({ task }: { task: TaskSummaryDto }) {
  return (
    <>
      {task.blocked && (
        <span
          className="inline-flex items-center gap-1 text-xs text-amber-700"
          title="Waiting on another task"
        >
          <Link2Off className="size-3.5" aria-hidden /> Blocked
        </span>
      )}
      {task.estimate !== null && (
        <span className="text-muted-foreground text-xs" title="Story points">
          {task.estimate} pts
        </span>
      )}
      {task.subtaskCount > 0 && (
        <span
          className="text-muted-foreground inline-flex items-center gap-1 text-xs"
          title="Subtasks completed"
        >
          <ListChecks className="size-3.5" aria-hidden />
          {task.subtasksCompleted}/{task.subtaskCount}
        </span>
      )}
      {task.attachmentCount > 0 && (
        <span
          className="text-muted-foreground inline-flex items-center gap-1 text-xs"
          title="Attached files"
        >
          <Paperclip className="size-3.5" aria-hidden />
          {task.attachmentCount}
        </span>
      )}
      {task.commentCount > 0 && (
        <span
          className="text-muted-foreground inline-flex items-center gap-1 text-xs"
          title="Comments"
        >
          <MessageSquare className="size-3.5" aria-hidden />
          {task.commentCount}
        </span>
      )}
    </>
  );
}
