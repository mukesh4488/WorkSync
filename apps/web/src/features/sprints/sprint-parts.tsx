import type { SprintDto, SprintStatus, VelocityPoint } from '@worksync/shared';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { formatDay } from '@/lib/task-meta';
import { cn } from '@/lib/utils';
import { SPRINT_STATUS_LABELS } from './sprint-logic';

const STATUS_STYLE: Record<SprintStatus, string> = {
  ACTIVE: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  PLANNED: 'bg-blue-50 text-blue-700 border-blue-200',
  COMPLETED: 'bg-slate-100 text-slate-700 border-slate-200',
};

export function SprintStatusBadge({ status }: { status: SprintStatus }) {
  return (
    <Badge variant="outline" className={cn(STATUS_STYLE[status])}>
      {SPRINT_STATUS_LABELS[status]}
    </Badge>
  );
}

export const dateRange = (sprint: Pick<SprintDto, 'startDate' | 'endDate'>) =>
  `${formatDay(sprint.startDate)} – ${formatDay(sprint.endDate)}`;

export function SprintProgress({ sprint }: { sprint: SprintDto }) {
  if (sprint.progress === null)
    return <p className="text-muted-foreground text-xs">No tasks yet</p>;
  return (
    <div>
      <div className="mb-1 flex justify-between text-xs">
        <span className="text-muted-foreground">
          {sprint.completedCount} of {sprint.taskCount} done
        </span>
        <span className="tabular-nums">{sprint.progress}%</span>
      </div>
      <Progress value={sprint.progress} className="h-1.5" aria-label={`${sprint.name} progress`} />
    </div>
  );
}

/** Bars for the last finished sprints: what was planned (light) and what got done (solid). */
export function VelocityChart({ data }: { data: VelocityPoint[] }) {
  if (data.length === 0) return null;
  const unit = data[data.length - 1]!.unit;
  const max = Math.max(1, ...data.flatMap((d) => [d.committed, d.completed]));
  return (
    <figure
      className="m-0"
      aria-label={`Velocity: ${unit} completed in the last ${data.length} sprints`}
    >
      <ul className="flex h-32 items-end gap-3">
        {data.map((d) => (
          <li
            key={d.sprintId}
            className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1"
          >
            <div className="flex h-full w-full items-end justify-center gap-1">
              <div
                className="bg-primary/25 w-1/3 max-w-6 rounded-t"
                style={{ height: `${(d.committed / max) * 100}%` }}
                title={`Planned: ${d.committed} ${d.unit}`}
              />
              <div
                className="bg-primary w-1/3 max-w-6 rounded-t"
                style={{ height: `${(d.completed / max) * 100}%` }}
                title={`Completed: ${d.completed} ${d.unit}`}
              />
            </div>
            <span
              className="text-muted-foreground w-full truncate text-center text-xs"
              title={d.name}
            >
              {d.name}
            </span>
            <span className="sr-only">
              {d.name}: {d.completed} of {d.committed} {d.unit} completed
            </span>
          </li>
        ))}
      </ul>
      <figcaption className="text-muted-foreground mt-2 text-xs">
        Light bar: planned · solid bar: completed ({unit})
      </figcaption>
    </figure>
  );
}
