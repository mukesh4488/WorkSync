import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { TASK_STATUS_ORDER, type TaskStatus, type TaskSummaryDto } from '@worksync/shared';
import { Loader2, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useMembers } from '@/features/organizations/use-organizations';
import { useOrg } from '@/features/organizations/org-context';
import { ApiError } from '@/lib/api';
import { STATUS_DOT, STATUS_LABELS } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import { cn } from '@/lib/utils';
import { boardCollision } from './board-collision';
import { COLUMN_PREFIX, computeDrop, groupByStatus } from './board-logic';
import { FilterBar } from './filter-bar';
import { useProjectCtx } from './project-context';
import { AssigneeStack, DueDate, LabelChip, PriorityBadge, TaskMeta } from './task-parts';
import { useLabels, useMoveTask, useTaskMutations, useTasks } from './use-projects';
import { useTaskFilters } from './use-task-filters';

// ------------------------------------------------------------------- a card

function CardBody({ task }: { task: TaskSummaryDto }) {
  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <span className="text-muted-foreground text-xs font-medium">{task.key}</span>
        <PriorityBadge priority={task.priority} />
      </div>
      <p className="mt-1 text-sm leading-snug font-medium break-words">{task.title}</p>
      {task.labels.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {task.labels.map((l) => (
            <LabelChip key={l.id} label={l} />
          ))}
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <DueDate task={task} />
        <TaskMeta task={task} />
        <div className="ml-auto">
          <AssigneeStack users={task.assignees} />
        </div>
      </div>
    </>
  );
}

function SortableCard({
  task,
  disabled,
  onOpen,
}: {
  task: TaskSummaryDto;
  disabled: boolean;
  onOpen: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
    disabled,
  });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      {...attributes}
      {...listeners}
      role="button"
      tabIndex={0}
      aria-label={`${task.key}: ${task.title}. ${disabled ? 'Press Enter to open.' : 'Press space to pick up and move, Enter to open.'}`}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpen();
        else listeners?.onKeyDown?.(e);
      }}
      className={cn(
        'bg-card cursor-pointer rounded-lg border p-3 shadow-xs transition-shadow hover:shadow-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
        isDragging && 'opacity-40',
      )}
    >
      <CardBody task={task} />
    </li>
  );
}

// ------------------------------------------------------------------ a column

function Column({
  status,
  tasks,
  canWrite,
  projectId,
  orgId,
  onOpen,
}: {
  status: TaskStatus;
  tasks: TaskSummaryDto[];
  canWrite: boolean;
  projectId: string;
  orgId: string;
  onOpen: (id: string) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `${COLUMN_PREFIX}${status}` });
  const { create } = useTaskMutations(orgId);
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState('');

  function submit() {
    const trimmed = title.trim();
    if (!trimmed) return setAdding(false);
    create.mutate(
      { projectId, title: trimmed, status },
      {
        onSuccess: () => {
          setTitle('');
          setAdding(false);
        },
        onError: toastError,
      },
    );
  }

  return (
    <section
      // The WHOLE column (header, padding, empty space) is the drop target for "bottom of this column".
      ref={setNodeRef}
      aria-label={`${STATUS_LABELS[status]} column`}
      className={cn(
        'bg-muted/50 flex w-72 shrink-0 flex-col rounded-xl border p-2',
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

      <SortableContext items={tasks.map((t) => t.id)} strategy={verticalListSortingStrategy}>
        <ul className="flex min-h-16 flex-1 flex-col gap-2 p-1">
          {tasks.map((t) => (
            <SortableCard key={t.id} task={t} disabled={!canWrite} onOpen={() => onOpen(t.id)} />
          ))}
        </ul>
      </SortableContext>

      {canWrite &&
        (adding ? (
          <div className="p-1">
            <Input
              autoFocus
              value={title}
              disabled={create.isPending}
              placeholder="Task title, then Enter"
              aria-label={`New task in ${STATUS_LABELS[status]}`}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submit();
                if (e.key === 'Escape') setAdding(false);
              }}
              onBlur={submit}
            />
            {create.isPending && (
              <Loader2
                className="text-muted-foreground mx-auto mt-2 size-4 animate-spin"
                aria-hidden
              />
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="text-muted-foreground hover:bg-muted hover:text-foreground flex items-center gap-1.5 rounded-md px-2 py-1.5 text-sm"
          >
            <Plus className="size-4" aria-hidden /> Add task
          </button>
        ))}
    </section>
  );
}

// ---------------------------------------------------------------------- page

export function BoardPage() {
  const { org } = useOrg();
  const { project, canWrite } = useProjectCtx();
  const filters = useTaskFilters();
  const { data, isPending, isError, refetch } = useTasks(org.id, project.id, {
    ...filters.query,
    limit: 200,
  });
  const { data: members = [] } = useMembers(org.id);
  const { data: labels = [] } = useLabels(org.id, project.id);
  const move = useMoveTask(org.id, project.id);
  const [activeId, setActiveId] = useState<string | null>(null);

  const tasks = useMemo(() => data?.items ?? [], [data]);
  const columns = useMemo(() => groupByStatus(tasks), [tasks]);
  const activeTask = tasks.find((t) => t.id === activeId) ?? null;

  const sensors = useSensors(
    // A small movement threshold keeps simple clicks working (they open the task).
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function onDragStart(event: DragStartEvent) {
    setActiveId(String(event.active.id));
  }

  function onDragEnd(event: DragEndEvent) {
    setActiveId(null);
    if (!event.over || !canWrite) return;
    const drop = computeDrop(tasks, String(event.active.id), String(event.over.id));
    if (!drop) return;
    move.mutate(
      { id: String(event.active.id), ...drop },
      {
        onError: (error) =>
          error instanceof ApiError && error.status === 400
            ? toast.error('The board changed. Refreshed — please try again.')
            : toastError(error),
      },
    );
  }

  return (
    <>
      <FilterBar
        state={filters.state}
        onChange={filters.set}
        onClear={filters.clear}
        active={filters.active}
        members={members}
        labels={labels}
      />
      {!canWrite && (
        <p className="text-muted-foreground mb-3 text-sm">
          This board is read-only for you{project.archivedAt ? ' (the project is archived)' : ''}.
        </p>
      )}
      {isPending ? (
        <div className="flex gap-3 overflow-x-auto" aria-busy>
          {TASK_STATUS_ORDER.map((s) => (
            <Skeleton key={s} className="h-64 w-72 shrink-0 rounded-xl" />
          ))}
        </div>
      ) : isError ? (
        <div className="py-10 text-center">
          <p className="mb-3 text-sm">Could not load the board.</p>
          <button className="text-primary text-sm underline" onClick={() => void refetch()}>
            Try again
          </button>
        </div>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={boardCollision}
          onDragStart={onDragStart}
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
                projectId={project.id}
                orgId={org.id}
                onOpen={filters.openTask}
              />
            ))}
          </div>
          <DragOverlay>
            {activeTask ? (
              <div className="bg-card w-72 rotate-1 rounded-lg border p-3 shadow-lg">
                <CardBody task={activeTask} />
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      )}
      {data && data.total > data.items.length && (
        <p className="text-muted-foreground mt-2 text-sm">
          Showing the first {data.items.length} of {data.total} tasks. Use filters to narrow the
          board.
        </p>
      )}
    </>
  );
}
