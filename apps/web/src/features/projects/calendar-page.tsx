import { isOverdue, todayIso } from '@worksync/shared';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useMembers } from '@/features/organizations/use-organizations';
import { useOrg } from '@/features/organizations/org-context';
import { PRIORITY_LABELS } from '@/lib/task-meta';
import { cn } from '@/lib/utils';
import { buildMonthGrid, shiftMonth, WEEKDAYS } from './calendar-logic';
import { FilterBar } from './filter-bar';
import { useProjectCtx } from './project-context';
import { useLabels, useTasks } from './use-projects';
import { useTaskFilters } from './use-task-filters';

/** Tasks laid out on a month calendar by due date. Click a task to open it. */
export function CalendarPage() {
  const { org } = useOrg();
  const { project } = useProjectCtx();
  const filters = useTaskFilters();
  const { data: members = [] } = useMembers(org.id);
  const { data: labels = [] } = useLabels(org.id, project.id);
  const today = todayIso();
  const [cursor, setCursor] = useState(() => ({
    year: Number(today.slice(0, 4)),
    month: Number(today.slice(5, 7)) - 1,
  }));

  const grid = useMemo(() => buildMonthGrid(cursor.year, cursor.month), [cursor]);
  const { data, isPending } = useTasks(org.id, project.id, {
    ...filters.query,
    includeSubtasks: true,
    dueAfter: grid[0]!.iso,
    dueBefore: grid.at(-1)!.iso,
    sort: 'dueDate',
    limit: 200,
  });

  const byDay = useMemo(() => {
    const map = new Map<string, NonNullable<typeof data>['items']>();
    for (const t of data?.items ?? []) {
      if (!t.dueDate) continue;
      map.set(t.dueDate, [...(map.get(t.dueDate) ?? []), t]);
    }
    return map;
  }, [data]);

  const monthLabel = new Date(Date.UTC(cursor.year, cursor.month, 1)).toLocaleDateString(
    undefined,
    {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    },
  );

  return (
    <>
      <FilterBar
        state={filters.state}
        onChange={filters.set}
        onClear={filters.clear}
        active={filters.active}
        members={members}
        labels={labels}
        showStatus
      />
      <div className="mb-3 flex items-center gap-2">
        <h2 className="min-w-40 text-lg font-semibold" aria-live="polite">
          {monthLabel}
        </h2>
        <Button
          variant="outline"
          size="icon"
          aria-label="Previous month"
          onClick={() => setCursor(shiftMonth(cursor.year, cursor.month, -1))}
        >
          <ChevronLeft />
        </Button>
        <Button
          variant="outline"
          size="icon"
          aria-label="Next month"
          onClick={() => setCursor(shiftMonth(cursor.year, cursor.month, 1))}
        >
          <ChevronRight />
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            setCursor({ year: Number(today.slice(0, 4)), month: Number(today.slice(5, 7)) - 1 })
          }
        >
          Today
        </Button>
        <p className="text-muted-foreground ml-auto hidden text-xs sm:block">
          Only tasks with a due date appear here.
        </p>
      </div>

      <div className="bg-card overflow-x-auto rounded-xl border" aria-busy={isPending}>
        <div className="min-w-[44rem]">
          <div className="text-muted-foreground bg-muted/40 grid grid-cols-7 border-b text-xs font-medium">
            {WEEKDAYS.map((d) => (
              <div key={d} className="px-2 py-1.5">
                {d}
              </div>
            ))}
          </div>
          <div className="grid grid-cols-7" role="grid" aria-label={`Tasks due in ${monthLabel}`}>
            {grid.map((day) => {
              const items = byDay.get(day.iso) ?? [];
              return (
                <div
                  key={day.iso}
                  role="gridcell"
                  className={cn(
                    'min-h-28 border-r border-b p-1.5 last:border-r-0',
                    !day.inMonth && 'bg-muted/30',
                  )}
                >
                  <span
                    className={cn(
                      'mb-1 inline-flex size-6 items-center justify-center rounded-full text-xs',
                      day.iso === today
                        ? 'bg-primary text-primary-foreground font-semibold'
                        : day.inMonth
                          ? ''
                          : 'text-muted-foreground',
                    )}
                  >
                    {day.day}
                  </span>
                  <ul className="space-y-1">
                    {items.slice(0, 4).map((t) => (
                      <li key={t.id}>
                        <button
                          type="button"
                          onClick={() => filters.openTask(t.id)}
                          title={`${t.key} · ${PRIORITY_LABELS[t.priority]} priority`}
                          className={cn(
                            'w-full truncate rounded px-1.5 py-0.5 text-left text-xs',
                            t.status === 'COMPLETED' || t.status === 'CANCELLED'
                              ? 'bg-emerald-50 text-emerald-800 line-through'
                              : isOverdue(t, today)
                                ? 'bg-red-50 text-red-700'
                                : 'bg-accent text-accent-foreground',
                          )}
                        >
                          {t.title}
                        </button>
                      </li>
                    ))}
                    {items.length > 4 && (
                      <li className="text-muted-foreground px-1.5 text-xs">
                        +{items.length - 4} more
                      </li>
                    )}
                  </ul>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}
