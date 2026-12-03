import type { SprintDto, SprintReport, SprintStatsDto } from '@worksync/shared';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { relativeTime } from '@/lib/task-meta';
import { BurndownChart } from './burndown-chart';
import { describeSprintEvent } from './sprint-logic';
import { useSprintHistory, useSprintStats } from './use-sprints';

function Figure({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div>
      <p className="text-2xl font-semibold tracking-tight tabular-nums">{value}</p>
      <p className="text-muted-foreground text-sm">{label}</p>
      {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
    </div>
  );
}

export function StatsFigures({ stats }: { stats: SprintStatsDto }) {
  return (
    <dl className="grid grid-cols-2 gap-5 sm:grid-cols-4" aria-label="Sprint numbers">
      <Figure
        label="Progress"
        value={stats.progress === null ? '–' : `${stats.progress}%`}
        hint={`${stats.completed} of ${stats.total - stats.cancelled} done`}
      />
      <Figure
        label="Remaining"
        value={stats.remaining}
        hint={stats.overdue > 0 ? `${stats.overdue} overdue` : undefined}
      />
      <Figure
        label={stats.unit === 'points' ? 'Points done' : 'Story points'}
        value={stats.unit === 'points' ? `${stats.points.completed} / ${stats.points.total}` : '–'}
        hint={
          stats.unit === 'points' && stats.points.unestimatedTasks > 0
            ? `${stats.points.unestimatedTasks} tasks not estimated`
            : undefined
        }
      />
      <Figure
        label="Days left"
        value={stats.days.remaining}
        hint={`day ${Math.min(stats.days.elapsed, stats.days.total)} of ${stats.days.total}`}
      />
    </dl>
  );
}

export function SprintHistory({ orgId, sprintId }: { orgId: string; sprintId: string }) {
  const { data: events, isPending } = useSprintHistory(orgId, sprintId, true);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">History</CardTitle>
      </CardHeader>
      <CardContent>
        {isPending ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <ul className="space-y-2 text-sm">
            {events!.slice(0, 30).map((e) => (
              <li key={e.id}>
                <span className="font-medium">{e.actor?.name ?? 'Someone'}</span>{' '}
                {describeSprintEvent(e.type, e.metadata)}
                <span className="text-muted-foreground"> · {relativeTime(e.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Numbers, burndown and history of a sprint that has not been completed. */
export function SprintOverview({ orgId, sprint }: { orgId: string; sprint: SprintDto }) {
  const { data: stats, isPending, isError } = useSprintStats(orgId, sprint.id);
  if (isPending) return <Skeleton className="h-64 w-full" />;
  if (isError) return <p className="text-sm">Could not load the sprint numbers.</p>;
  return (
    <div className="space-y-6">
      {sprint.goal && (
        <Card>
          <CardContent className="pt-6">
            <p className="text-muted-foreground mb-1 text-xs font-semibold tracking-wide uppercase">
              Goal
            </p>
            <p className="text-sm">{sprint.goal}</p>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardContent className="pt-6">
          <StatsFigures stats={stats} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Burndown</CardTitle>
        </CardHeader>
        <CardContent>
          <BurndownChart points={stats.burndown} unit={stats.unit} />
        </CardContent>
      </Card>
      <SprintHistory orgId={orgId} sprintId={sprint.id} />
    </div>
  );
}

const OUTCOME_LABEL = {
  DONE: 'Done',
  CARRIED_OVER: 'Carried over',
  DROPPED: 'Back to backlog',
} as const;

/** The frozen report of a completed sprint. */
export function SprintReportView({
  report,
  stats,
  orgId,
  sprint,
}: {
  report: SprintReport;
  stats: SprintStatsDto;
  orgId: string;
  sprint: SprintDto;
}) {
  const unit = report.unit === 'points' ? 'pts' : 'tasks';
  return (
    <div className="space-y-6">
      {sprint.goal && (
        <Card>
          <CardContent className="pt-6">
            <p className="text-muted-foreground mb-1 text-xs font-semibold tracking-wide uppercase">
              Goal
            </p>
            <p className="text-sm">{sprint.goal}</p>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardContent className="pt-6">
          <dl className="grid grid-cols-2 gap-5 sm:grid-cols-4" aria-label="Sprint results">
            <Figure label="Completed" value={report.totals.completed} />
            <Figure
              label="Carried over"
              value={report.totals.carriedOver}
              hint={report.carriedOverTo ? `to “${report.carriedOverTo.name}”` : undefined}
            />
            <Figure label="Back to backlog" value={report.totals.dropped} />
            <Figure
              label={report.unit === 'points' ? 'Points completed' : 'Tasks completed'}
              value={
                report.unit === 'points'
                  ? `${report.totals.points.completed} / ${report.totals.points.planned}`
                  : `${report.totals.completed} / ${stats.total - stats.cancelled}`
              }
            />
          </dl>
          <p className="text-muted-foreground mt-4 text-sm">
            Started with {report.scope.atStart} {report.scope.atStart === 1 ? 'task' : 'tasks'};{' '}
            {report.scope.added} added and {report.scope.removed} removed while it ran;{' '}
            {report.scope.atEnd} at the end ({unit} shown where estimated).
          </p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Burndown</CardTitle>
        </CardHeader>
        <CardContent>
          <BurndownChart points={report.burndown} unit={report.unit} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">By person</CardTitle>
        </CardHeader>
        <CardContent>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-muted-foreground text-left text-xs">
                <th className="py-1 font-medium">Person</th>
                <th className="py-1 text-right font-medium">Completed</th>
                <th className="py-1 text-right font-medium">Not finished</th>
              </tr>
            </thead>
            <tbody>
              {report.byAssignee.map((p) => (
                <tr key={p.name} className="border-t">
                  <td className="py-1.5">{p.name}</td>
                  <td className="py-1.5 text-right tabular-nums">{p.completed}</td>
                  <td className="py-1.5 text-right tabular-nums">{p.open}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Tasks</CardTitle>
          <p className="text-muted-foreground text-sm">
            As they were when the sprint was completed.
          </p>
        </CardHeader>
        <CardContent>
          <ul className="divide-y" aria-label="Tasks in the report">
            {report.tasks.map((t) => (
              <li
                key={t.taskId}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm"
              >
                <span className="text-muted-foreground text-xs font-medium">{t.key}</span>
                <span className="min-w-0 flex-1">{t.title}</span>
                {t.estimate !== null && (
                  <span className="text-muted-foreground text-xs">{t.estimate} pts</span>
                )}
                <Badge variant="outline">{OUTCOME_LABEL[t.outcome]}</Badge>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
      <SprintHistory orgId={orgId} sprintId={sprint.id} />
    </div>
  );
}
