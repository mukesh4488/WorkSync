import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { TASK_STATUS_ORDER, type TaskStatus, type TaskSummaryDto } from '@worksync/shared';
import { useMemo, useState } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { PriorityBadge } from '@/features/projects/task-parts';
import { useTaskMutations, useTasks } from '@/features/projects/use-projects';
import { STATUS_DOT, STATUS_LABELS } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import { cn } from '@/lib/utils';
import { groupForSprintBoard } from './sprint-logic';

function Card({ task }: { task: TaskSummaryDto }) {
  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <span className="text-muted-foreground text-xs font-medium">{task.key}</span>
        <PriorityBadge priority={task.priority} />
      </div>
      <p className="mt-1 text-sm leading-snug font-medium break-words">{task.title}</p>
      <div className="text-muted-foreground mt-2 flex flex-wrap items-center gap-x-3 text-xs">
        <span>{task.projectName}</span>
        {task.estimate !== null && <span>{task.estimate} pts</span>}
        {task.assignees.length > 0 && <span>{task.assignees.map((a) => a.name).join(', ')}</span>}
      </div>
    </>
  );
}

function DraggableCard({
  task,
  disabled,
  onOpen,
}: {
  task: TaskSummaryDto;
  disabled: boolean;
  onOpen: () => void;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: task.id, disabled });
  return (
    <li
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      role="button"
      tabIndex={0}
      aria-label={`${task.key}: ${task.title}. ${disabled ? 'Press Enter to open.' : 'Press space to pick up and move to another column, Enter to open.'}`}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpen();
        else listeners?.onKeyDown?.(e);
      }}
      className={cn(
        'bg-card cursor-pointer rounded-lg border p-3 shadow-xs hover:shadow-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
        isDragging && 'opacity-40',
      )}
    >
      <Card task={task} />
    </li>
  );
}

function Column({
  status,
  tasks,
  canWrite,
  onOpen,
}: {
  status: TaskStatus;
  tasks: TaskSummaryDto[];
  canWrite: boolean;
  onOpen: (id: string) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: status });
  return (
    <section
      ref={setNodeRef}
      aria-label={`${STATUS_LABELS[status]} column`}
      className={cn(
        'bg-muted/50 flex w-64 shrink-0 flex-col rounded-xl border p-2',
        isOver && 'ring-primary/40 ring-2',
      )}
    >
      <header className="flex items-center gap-2 px-2 py-1.5">
        <span className={cn('size-2.5 rounded-full', STATUS_DOT[status])} aria-hidden />
        <h3 className="text-sm font-semibold">{STATUS_LABELS[status]}</h3>
        <span
          className="text-muted-foreground ml-auto text-xs"
          aria-label={`${tasks.length} tasks`}
        >
          {tasks.length}
        </span>
      </header>
      <ul className="flex min-h-16 flex-1 flex-col gap-2 p-1">
        {tasks.map((t) => (
          <DraggableCard key={t.id} task={t} disabled={!canWrite} onOpen={() => onOpen(t.id)} />
        ))}
      </ul>
    </section>
  );
}

/**
 * The board of one sprint. Tasks come from several projects, so dragging only changes the
 * STATUS (the column). Order inside a column is by priority, because task order is kept per
 * project and cannot be compared across projects.
 */
export function SprintBoard({
  orgId,
  sprintId,
  canWrite,
  onOpen,
}: {
  orgId: string;
  sprintId: string;
  canWrite: boolean;
  onOpen: (id: string) => void;
}) {
  const { data, isPending, isError, refetch } = useTasks(orgId, undefined, {
    sprintId,
    limit: 200,
  });
  const { update } = useTaskMutations(orgId);
  const [activeId, setActiveId] = useState<string | null>(null);
  const tasks = useMemo(() => data?.items ?? [], [data]);
  const columns = useMemo(() => groupForSprintBoard(tasks), [tasks]);
  const active = tasks.find((t) => t.id === activeId) ?? null;
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );

  function onDragEnd(event: DragEndEvent) {
    setActiveId(null);
    const task = tasks.find((t) => t.id === String(event.active.id));
    const status = event.over?.id as TaskStatus | undefined;
    if (!task || !status || status === task.status || !canWrite) return;
    update.mutate({ id: task.id, status }, { onError: toastError });
  }

  if (isPending) {
    return (
      <div className="flex gap-3 overflow-x-auto" aria-busy>
        {TASK_STATUS_ORDER.map((s) => (
          <Skeleton key={s} className="h-64 w-64 shrink-0 rounded-xl" />
        ))}
      </div>
    );
  }
  if (isError) {
    return (
      <div className="py-10 text-center">
        <p className="mb-3 text-sm">Could not load the board.</p>
        <button className="text-primary text-sm underline" onClick={() => void refetch()}>
          Try again
        </button>
      </div>
    );
  }
  return (
    <>
      {tasks.length === 0 && (
        <p className="text-muted-foreground mb-3 text-sm">
          No tasks in this sprint yet. Add some on the Planning tab.
        </p>
      )}
      {!canWrite && (
        <p className="text-muted-foreground mb-3 text-sm">This board is read-only for you.</p>
      )}
      <DndContext
        sensors={sensors}
        onDragStart={(e) => setActiveId(String(e.active.id))}
        onDragEnd={onDragEnd}
        onDragCancel={() => setActiveId(null)}
      >
        <div className="flex gap-3 overflow-x-auto pb-4">
          {TASK_STATUS_ORDER.map((status) => (
            <Column
              key={status}
              status={status}
              tasks={columns[status]}
              canWrite={canWrite}
              onOpen={onOpen}
            />
          ))}
        </div>
        <DragOverlay>
          {active ? (
            <div className="bg-card w-64 rotate-1 rounded-lg border p-3 shadow-lg">
              <Card task={active} />
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </>
  );
}
