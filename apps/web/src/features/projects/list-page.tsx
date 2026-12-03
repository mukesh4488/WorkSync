import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useMembers } from '@/features/organizations/use-organizations';
import { useOrg } from '@/features/organizations/org-context';
import { cn } from '@/lib/utils';
import { FilterBar } from './filter-bar';
import { useProjectCtx } from './project-context';
import {
  AssigneeStack,
  DueDate,
  LabelChip,
  PriorityBadge,
  StatusBadge,
  TaskMeta,
} from './task-parts';
import { useLabels, useTasks } from './use-projects';
import { useTaskFilters } from './use-task-filters';

type SortKey = 'number' | 'priority' | 'dueDate' | 'updatedAt';
const PAGE_SIZE = 50;

function SortHeader({
  label,
  field,
  sort,
  order,
  onSort,
  className,
}: {
  label: string;
  field: SortKey;
  sort: SortKey;
  order: 'asc' | 'desc';
  onSort: (field: SortKey) => void;
  className?: string;
}) {
  const active = sort === field;
  return (
    <button
      type="button"
      onClick={() => onSort(field)}
      className={cn(
        'hover:text-foreground flex items-center gap-1 text-left',
        active && 'text-foreground',
        className,
      )}
      aria-label={`Sort by ${label}${active ? `, currently ${order === 'asc' ? 'ascending' : 'descending'}` : ''}`}
    >
      {label}
      {active &&
        (order === 'asc' ? (
          <ArrowUp className="size-3.5" aria-hidden />
        ) : (
          <ArrowDown className="size-3.5" aria-hidden />
        ))}
    </button>
  );
}

/** A sortable, filterable table of every task in the project (subtasks included, so search finds them). */
export function ListPage() {
  const { org } = useOrg();
  const { project } = useProjectCtx();
  const filters = useTaskFilters();
  const { data: members = [] } = useMembers(org.id);
  const { data: labels = [] } = useLabels(org.id, project.id);
  const [sort, setSort] = useState<SortKey>('number');
  const [order, setOrder] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);

  const { data, isPending, isError } = useTasks(org.id, project.id, {
    ...filters.query,
    includeSubtasks: true,
    sort,
    order,
    page,
    limit: PAGE_SIZE,
  });

  function onSort(field: SortKey) {
    setPage(1);
    if (field === sort) setOrder(order === 'asc' ? 'desc' : 'asc');
    else {
      setSort(field);
      setOrder(field === 'priority' || field === 'updatedAt' ? 'desc' : 'asc');
    }
  }

  const totalPages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;

  return (
    <>
      <FilterBar
        state={filters.state}
        onChange={(patch) => {
          setPage(1);
          filters.set(patch);
        }}
        onClear={() => {
          setPage(1);
          filters.clear();
        }}
        active={filters.active}
        members={members}
        labels={labels}
        showStatus
      />

      <div className="bg-card overflow-hidden rounded-xl border">
        <div
          className="text-muted-foreground bg-muted/40 hidden grid-cols-[6rem_1fr_9rem_7rem_8rem_8rem] gap-3 border-b px-4 py-2 text-xs font-medium md:grid"
          role="row"
        >
          <SortHeader label="Key" field="number" sort={sort} order={order} onSort={onSort} />
          <span>Task</span>
          <span>Status</span>
          <SortHeader label="Priority" field="priority" sort={sort} order={order} onSort={onSort} />
          <span>Assignees</span>
          <SortHeader label="Due" field="dueDate" sort={sort} order={order} onSort={onSort} />
        </div>

        {isPending ? (
          <div className="space-y-2 p-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : isError ? (
          <p className="p-6 text-center text-sm">Could not load tasks.</p>
        ) : data.items.length === 0 ? (
          <div className="p-10 text-center">
            <p className="font-medium">
              {filters.active ? 'No tasks match these filters' : 'No tasks yet'}
            </p>
            <p className="text-muted-foreground mt-1 text-sm">
              {filters.active
                ? 'Try clearing a filter.'
                : 'Create the first task with the “New task” button.'}
            </p>
          </div>
        ) : (
          <ul className="divide-y">
            {data.items.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  onClick={() => filters.openTask(t.id)}
                  className="hover:bg-muted/50 grid w-full grid-cols-1 items-center gap-x-3 gap-y-1 px-4 py-3 text-left md:grid-cols-[6rem_1fr_9rem_7rem_8rem_8rem]"
                >
                  <span className="text-muted-foreground text-xs font-medium">{t.key}</span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">
                      {t.parentTaskId && <span className="text-muted-foreground mr-1">↳</span>}
                      {t.title}
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                      {t.labels.map((l) => (
                        <LabelChip key={l.id} label={l} />
                      ))}
                      <TaskMeta task={t} />
                    </span>
                  </span>
                  <StatusBadge status={t.status} />
                  <span>
                    <PriorityBadge priority={t.priority} />
                  </span>
                  <span>
                    <AssigneeStack users={t.assignees} />
                  </span>
                  <span>
                    <DueDate task={t} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {data && data.total > PAGE_SIZE && (
        <div className="mt-3 flex items-center justify-between text-sm">
          <span className="text-muted-foreground">
            {data.total} tasks · page {page} of {totalPages}
          </span>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              <ChevronLeft /> Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={page >= totalPages}
              onClick={() => setPage(page + 1)}
            >
              Next <ChevronRight />
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
