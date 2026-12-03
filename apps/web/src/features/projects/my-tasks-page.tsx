import { isOverdue, todayIso, type TaskSummaryDto } from '@worksync/shared';
import { CircleCheck } from 'lucide-react';
import { useMemo } from 'react';
import { PageHeader } from '@/components/layout/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { useMembers } from '@/features/organizations/use-organizations';
import { useOrg } from '@/features/organizations/org-context';
import { toIso } from './calendar-logic';
import { FilterBar } from './filter-bar';
import {
  AssigneeStack,
  DueDate,
  LabelChip,
  PriorityBadge,
  StatusBadge,
  TaskMeta,
} from './task-parts';
import { TaskSheet } from './task-sheet';
import { useTasks } from './use-projects';
import { useTaskFilters } from './use-task-filters';

type Group = { title: string; tasks: TaskSummaryDto[]; tone?: 'danger' };

/** Open tasks assigned to me, across every project, grouped by when they are due. */
export function MyTasksPage() {
  const { org } = useOrg();
  const filters = useTaskFilters();
  const { data: members = [] } = useMembers(org.id);
  const { data, isPending, isError } = useTasks(org.id, undefined, {
    ...filters.query,
    assignee: 'me',
    includeSubtasks: true,
    sort: 'dueDate',
    limit: 200,
    status: filters.query.status ?? ['BACKLOG', 'TODO', 'IN_PROGRESS', 'IN_REVIEW'],
  });

  const groups: Group[] = useMemo(() => {
    const today = todayIso();
    const weekEnd = toIso(new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86_400_000));
    const buckets: Group[] = [
      { title: 'Overdue', tasks: [], tone: 'danger' },
      { title: 'Due today', tasks: [] },
      { title: 'Next 7 days', tasks: [] },
      { title: 'Later', tasks: [] },
      { title: 'No due date', tasks: [] },
    ];
    for (const t of data?.items ?? []) {
      if (isOverdue(t, today)) buckets[0]!.tasks.push(t);
      else if (t.dueDate === today) buckets[1]!.tasks.push(t);
      else if (t.dueDate && t.dueDate <= weekEnd) buckets[2]!.tasks.push(t);
      else if (t.dueDate) buckets[3]!.tasks.push(t);
      else buckets[4]!.tasks.push(t);
    }
    return buckets.filter((b) => b.tasks.length > 0);
  }, [data]);

  return (
    <>
      <PageHeader
        title="My Tasks"
        description="Open tasks assigned to you across all projects. Finished and cancelled tasks are hidden."
      />
      <FilterBar
        state={filters.state}
        onChange={filters.set}
        onClear={filters.clear}
        active={filters.active}
        members={members}
        labels={[]}
        showAssignee={false}
      />

      {isPending ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      ) : isError ? (
        <p className="py-10 text-center text-sm">Could not load your tasks.</p>
      ) : groups.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-16 text-center">
          <CircleCheck className="size-10 text-emerald-500" aria-hidden />
          <p className="font-medium">
            {filters.active ? 'No tasks match these filters' : 'You have no open tasks'}
          </p>
          <p className="text-muted-foreground max-w-sm text-sm">
            {filters.active ? 'Try clearing a filter.' : 'Tasks assigned to you will appear here.'}
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {groups.map((g) => (
            <section key={g.title} aria-label={g.title}>
              <h2
                className={`mb-2 text-sm font-semibold ${g.tone === 'danger' ? 'text-red-600' : ''}`}
              >
                {g.title}{' '}
                <span className="text-muted-foreground font-normal">({g.tasks.length})</span>
              </h2>
              <ul className="bg-card divide-y rounded-xl border">
                {g.tasks.map((t) => (
                  <li key={t.id}>
                    <button
                      type="button"
                      onClick={() => filters.openTask(t.id)}
                      className="hover:bg-muted/50 flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left"
                    >
                      <span className="text-muted-foreground w-20 shrink-0 text-xs font-medium">
                        {t.key}
                      </span>
                      <span className="min-w-48 flex-1">
                        <span className="block truncate text-sm font-medium">{t.title}</span>
                        <span className="text-muted-foreground block text-xs">{t.projectName}</span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                          {t.labels.map((l) => (
                            <LabelChip key={l.id} label={l} />
                          ))}
                          <TaskMeta task={t} />
                        </span>
                      </span>
                      <StatusBadge status={t.status} />
                      <PriorityBadge priority={t.priority} />
                      <DueDate task={t} className="w-28" />
                      <AssigneeStack users={t.assignees} />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      <TaskSheet taskId={filters.taskId} onOpen={filters.openTask} />
    </>
  );
}
