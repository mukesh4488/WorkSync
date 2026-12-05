import type {
  SprintAnalyticsDto,
  TaskAnalyticsDto,
  TaskPriority,
  TaskStatus,
  WorkflowAnalyticsDto,
  WorkflowRunStatus,
} from '@worksync/shared';
import { Link } from 'react-router-dom';
import { SprintStatusBadge } from '@/features/sprints/sprint-parts';
import { formatDay, PRIORITY_LABELS, STATUS_DOT, STATUS_LABELS } from '@/lib/task-meta';
import {
  BarList,
  ChartCard,
  EmptyNote,
  StatCard,
  StatGrid,
  TrendChart,
  type BarItem,
} from './analytics-charts';
import { formatDays, formatDuration, percent } from './analytics-filters';

const SNAPSHOT = 'Tasks as they are now. The date range does not change this.';
const ACTIVITY = 'What happened inside the date range.';

const STATUS_ORDER: TaskStatus[] = [
  'BACKLOG',
  'TODO',
  'IN_PROGRESS',
  'IN_REVIEW',
  'COMPLETED',
  'CANCELLED',
];
const PRIORITY_ORDER: TaskPriority[] = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const PRIORITY_BAR: Record<TaskPriority, string> = {
  LOW: 'bg-slate-400',
  MEDIUM: 'bg-blue-500',
  HIGH: 'bg-orange-500',
  CRITICAL: 'bg-red-500',
};
const RUN_ORDER: WorkflowRunStatus[] = ['SUCCEEDED', 'FAILED', 'SKIPPED', 'RUNNING', 'QUEUED'];
const RUN_LABEL: Record<WorkflowRunStatus, string> = {
  SUCCEEDED: 'Succeeded',
  FAILED: 'Failed',
  SKIPPED: 'Skipped (conditions not met)',
  RUNNING: 'Running',
  QUEUED: 'Queued',
};
const RUN_BAR: Record<WorkflowRunStatus, string> = {
  SUCCEEDED: 'bg-emerald-500',
  FAILED: 'bg-red-500',
  SKIPPED: 'bg-slate-400',
  RUNNING: 'bg-amber-500',
  QUEUED: 'bg-blue-500',
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ------------------------------------------------------------------------------- tasks

export function TaskCards({ data }: { data: TaskAnalyticsDto }) {
  const s = data.summary;
  return (
    <StatGrid label="Task summary">
      <StatCard label="Total tasks" value={s.total} hint={`${s.cancelled} cancelled`} />
      <StatCard label="Open" value={s.open} hint="Not completed or cancelled" />
      <StatCard label="Completed" value={s.completed} tone="good" />
      <StatCard
        label="Overdue"
        value={s.overdue}
        tone={s.overdue > 0 ? 'danger' : 'default'}
        hint="Open, past the due date"
      />
      <StatCard
        label="Completion rate"
        value={s.completionRate === null ? null : percent(s.completionRate)}
        whenNull="There are no tasks yet, so there is no rate."
        hint="Completed out of all tasks that are not cancelled"
      />
      <StatCard
        label="Average days to complete"
        value={data.cycle.averageDays === null ? null : formatDays(data.cycle.averageDays)}
        whenNull="No task was completed in this date range."
        hint={`${plural(data.cycle.completedInRange, 'task')} completed in range`}
      />
    </StatGrid>
  );
}

export function TasksPanel({ data }: { data: TaskAnalyticsDto }) {
  const { workload } = data;
  const people: BarItem[] = workload.people.map((p) => ({
    key: p.userId,
    label: p.name,
    value: p.open,
    detail: p.overdue > 0 ? `${p.overdue} overdue` : undefined,
  }));
  if (workload.unassigned > 0)
    people.push({
      key: 'unassigned',
      label: 'Unassigned',
      value: workload.unassigned,
      className: 'bg-slate-400',
    });
  return (
    <div className="space-y-4">
      <TaskCards data={data} />
      <div className="grid gap-4 lg:grid-cols-2">
        <ChartCard title="Tasks by status" note={SNAPSHOT}>
          {data.summary.total === 0 ? (
            <EmptyNote>No tasks match these filters.</EmptyNote>
          ) : (
            <BarList
              ariaLabel="Tasks by status"
              items={STATUS_ORDER.map((st) => ({
                key: st,
                label: STATUS_LABELS[st],
                value: data.byStatus[st],
                className: STATUS_DOT[st],
              }))}
            />
          )}
        </ChartCard>
        <ChartCard title="Tasks by priority" note={SNAPSHOT}>
          {data.summary.total === 0 ? (
            <EmptyNote>No tasks match these filters.</EmptyNote>
          ) : (
            <BarList
              ariaLabel="Tasks by priority"
              items={PRIORITY_ORDER.map((p) => ({
                key: p,
                label: PRIORITY_LABELS[p],
                value: data.byPriority[p],
                className: PRIORITY_BAR[p],
              }))}
            />
          )}
        </ChartCard>
      </div>
      <ChartCard title="Workload: open tasks per person" note={SNAPSHOT}>
        {people.length === 0 ? (
          <EmptyNote>No open tasks. Nobody has work waiting.</EmptyNote>
        ) : (
          <>
            <BarList ariaLabel="Open tasks per person" items={people} />
            <p className="text-muted-foreground mt-3 text-xs">
              A task with two people counts once for each of them.
              {workload.truncated ? ' Showing the 20 people with the most open tasks.' : ''}
            </p>
          </>
        )}
      </ChartCard>
      <ChartCard title="Created and completed per day" note={ACTIVITY}>
        <TrendChart
          points={data.series}
          ariaLabel="Tasks created and completed per day"
          emptyText="No task was created or completed in this date range."
          series={[
            {
              key: 'created',
              label: 'Created',
              className: 'text-blue-500',
              pick: (p) => p.created,
            },
            {
              key: 'completed',
              label: 'Completed',
              className: 'text-emerald-500',
              pick: (p) => p.completed,
            },
          ]}
        />
      </ChartCard>
      <ChartCard title="Cycle time" note={ACTIVITY}>
        <dl className="grid gap-3 sm:grid-cols-2">
          <StatCard
            label="Completed in this range"
            value={data.cycle.completedInRange}
            hint="Only tasks completed inside the range"
          />
          <StatCard
            label="Average days from creation to completion"
            value={data.cycle.averageDays === null ? null : formatDays(data.cycle.averageDays)}
            whenNull="No task was completed in this date range, so there is nothing to average."
          />
        </dl>
      </ChartCard>
    </div>
  );
}

// ----------------------------------------------------------------------------- sprints

export function SprintCards({ data }: { data: SprintAnalyticsDto }) {
  const c = data.completed;
  const none = 'No sprint finished in this date range.';
  return (
    <StatGrid label="Sprint summary">
      <StatCard
        label="Sprints in range"
        value={data.counts.total}
        hint={`${data.counts.completed} completed · ${data.counts.active} active · ${data.counts.planned} planned`}
      />
      <StatCard
        label="Sprint completion rate"
        value={c.completionRate === null ? null : percent(c.completionRate)}
        whenNull={none}
        hint="Tasks done out of tasks planned, finished sprints only"
      />
      <StatCard
        label="Tasks completed"
        value={data.counts.completed === 0 ? null : `${c.tasksCompleted} of ${c.tasksPlanned}`}
        whenNull={none}
      />
      <StatCard
        label="Points completed"
        value={data.counts.completed === 0 ? null : `${c.pointsCompleted} of ${c.pointsPlanned}`}
        whenNull={none}
      />
      <StatCard
        label="Average velocity"
        value={c.averageVelocityPoints === null ? null : `${c.averageVelocityPoints} pts`}
        whenNull={none}
        hint={
          c.averageVelocityTasks === null ? undefined : `${c.averageVelocityTasks} tasks per sprint`
        }
      />
      <StatCard
        label="Carried over / dropped"
        value={data.counts.completed === 0 ? null : `${c.carriedOver} / ${c.dropped}`}
        whenNull={none}
        hint="Unfinished work moved on, or sent back to the backlog"
      />
    </StatGrid>
  );
}

export function SprintsPanel({
  data,
  basePath,
  projectFiltered,
}: {
  data: SprintAnalyticsDto;
  basePath: string;
  projectFiltered: boolean;
}) {
  const withTasks = data.sprints.filter((s) => s.tasks.planned > 0);
  const finished = data.sprints.filter((s) => s.status === 'COMPLETED');
  return (
    <div className="space-y-4">
      <SprintCards data={data} />
      {data.sprints.length === 0 ? (
        <EmptyNote>No sprint overlaps this date range and these filters.</EmptyNote>
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <ChartCard
              title="Tasks: planned vs completed"
              note="Each bar is the planned tasks; the filled part is what is done. Cancelled tasks are not planned work."
            >
              {withTasks.length === 0 ? (
                <EmptyNote>No sprint in this range has tasks yet.</EmptyNote>
              ) : (
                <BarList
                  ariaLabel="Planned and completed tasks per sprint"
                  items={withTasks.map((s) => ({
                    key: s.id,
                    label: s.name,
                    value: s.tasks.completed,
                    total: s.tasks.planned,
                    detail: percent(s.completionRate),
                  }))}
                />
              )}
            </ChartCard>
            <ChartCard
              title="Velocity: points completed"
              note="Finished sprints only. A task without an estimate counts as 0 points."
            >
              {finished.length === 0 ? (
                <EmptyNote>No sprint finished in this date range.</EmptyNote>
              ) : (
                <BarList
                  ariaLabel="Points completed per finished sprint"
                  unit=" pts"
                  items={finished.map((s) => ({
                    key: s.id,
                    label: s.name,
                    value: s.points.completed,
                    total: s.points.planned,
                  }))}
                />
              )}
            </ChartCard>
          </div>
          <ChartCard
            title="Sprint history"
            note={
              projectFiltered
                ? 'Only the chosen project’s tasks are counted. Scope changes cannot be split by project.'
                : 'Oldest first. Planned and active sprints are counted live; finished sprints use the numbers saved when they ended.'
            }
          >
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-sm">
                <caption className="sr-only">Sprints in the selected date range</caption>
                <thead className="text-muted-foreground text-left text-xs">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Sprint</th>
                    <th className="py-2 pr-3 font-medium">Status</th>
                    <th className="py-2 pr-3 font-medium">Dates</th>
                    <th className="py-2 pr-3 text-right font-medium">Tasks</th>
                    <th className="py-2 pr-3 text-right font-medium">Points</th>
                    <th className="py-2 pr-3 text-right font-medium">Rate</th>
                    <th className="py-2 pr-3 text-right font-medium">Carried over</th>
                    <th className="py-2 text-right font-medium">Dropped</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {data.sprints.map((s) => (
                    <tr key={s.id}>
                      <td className="py-2 pr-3 font-medium">
                        <Link to={`${basePath}/sprints/${s.id}`} className="hover:underline">
                          {s.name}
                        </Link>
                      </td>
                      <td className="py-2 pr-3">
                        <SprintStatusBadge status={s.status} />
                      </td>
                      <td className="text-muted-foreground py-2 pr-3 whitespace-nowrap">
                        {formatDay(s.startDate)} – {formatDay(s.endDate)}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">
                        {s.tasks.completed} / {s.tasks.planned}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">
                        {s.points.completed} / {s.points.planned}
                      </td>
                      <td
                        className="py-2 pr-3 text-right tabular-nums"
                        title={s.completionRate === null ? 'No tasks planned' : undefined}
                      >
                        {percent(s.completionRate)}
                      </td>
                      <td
                        className="py-2 pr-3 text-right tabular-nums"
                        title={
                          s.carriedOver === null ? 'Known when the sprint is completed' : undefined
                        }
                      >
                        {s.carriedOver ?? '—'}
                      </td>
                      <td
                        className="py-2 text-right tabular-nums"
                        title={
                          s.dropped === null ? 'Known when the sprint is completed' : undefined
                        }
                      >
                        {s.dropped ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.truncated && (
              <p className="text-muted-foreground mt-3 text-xs">
                Showing the first 200 sprints. Narrow the date range to see the others.
              </p>
            )}
          </ChartCard>
        </>
      )}
    </div>
  );
}

// --------------------------------------------------------------------------- workflows

export function WorkflowCards({ data }: { data: WorkflowAnalyticsDto }) {
  const s = data.summary;
  const unfinished = 'No run has finished in this date range yet.';
  return (
    <StatGrid label="Automation summary">
      <StatCard label="Executions" value={s.total} hint="Runs started in this range" />
      <StatCard label="Succeeded" value={s.byStatus.SUCCEEDED} tone="good" />
      <StatCard
        label="Failed"
        value={s.byStatus.FAILED}
        tone={s.byStatus.FAILED > 0 ? 'danger' : 'default'}
      />
      <StatCard
        label="Success rate"
        value={s.successRate === null ? null : percent(s.successRate)}
        whenNull={unfinished}
        hint="Succeeded out of succeeded and failed runs"
      />
      <StatCard
        label="Failure rate"
        value={s.failureRate === null ? null : percent(s.failureRate)}
        whenNull={unfinished}
      />
      <StatCard
        label="Average duration"
        value={s.duration.averageMs === null ? null : formatDuration(s.duration.averageMs)}
        whenNull="No finished run has both a start and an end time."
        hint={`${plural(s.duration.measured, 'run')} measured`}
      />
    </StatGrid>
  );
}

export function WorkflowsPanel({
  data,
  basePath,
}: {
  data: WorkflowAnalyticsDto;
  basePath: string;
}) {
  const s = data.summary;
  return (
    <div className="space-y-4">
      <WorkflowCards data={data} />
      {s.total === 0 ? (
        <EmptyNote>No automation ran in this date range with these filters.</EmptyNote>
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <ChartCard
              title="Executions by status"
              note="Skipped, queued and running runs are not part of the success and failure rates."
            >
              <BarList
                ariaLabel="Executions by status"
                items={RUN_ORDER.map((st) => ({
                  key: st,
                  label: RUN_LABEL[st],
                  value: s.byStatus[st],
                  className: RUN_BAR[st],
                }))}
              />
            </ChartCard>
            <ChartCard title="Executions per day" note="Counted by the day each run was started.">
              <TrendChart
                points={data.series}
                ariaLabel="Executions per day"
                emptyText="No run was started in this date range."
                series={[
                  { key: 'total', label: 'All', className: 'text-slate-400', pick: (p) => p.total },
                  {
                    key: 'succeeded',
                    label: 'Succeeded',
                    className: 'text-emerald-500',
                    pick: (p) => p.succeeded,
                  },
                  {
                    key: 'failed',
                    label: 'Failed',
                    className: 'text-red-500',
                    pick: (p) => p.failed,
                  },
                ]}
              />
            </ChartCard>
          </div>
          <ChartCard
            title="By workflow"
            note="The most active workflows first. Archived workflows stay in because their runs are history."
          >
            <div className="overflow-x-auto">
              <table className="w-full min-w-[480px] text-sm">
                <caption className="sr-only">Executions per workflow</caption>
                <thead className="text-muted-foreground text-left text-xs">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Workflow</th>
                    <th className="py-2 pr-3 text-right font-medium">Runs</th>
                    <th className="py-2 pr-3 text-right font-medium">Succeeded</th>
                    <th className="py-2 pr-3 text-right font-medium">Failed</th>
                    <th className="py-2 pr-3 text-right font-medium">Skipped</th>
                    <th className="py-2 text-right font-medium">Success rate</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {data.workflows.map((w) => (
                    <tr key={w.workflowId}>
                      <td className="py-2 pr-3 font-medium">
                        <Link
                          to={`${basePath}/automations/${w.workflowId}/history`}
                          className="hover:underline"
                        >
                          {w.name}
                        </Link>
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">{w.total}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{w.succeeded}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{w.failed}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{w.skipped}</td>
                      <td
                        className="py-2 text-right tabular-nums"
                        title={w.successRate === null ? 'No run has finished' : undefined}
                      >
                        {percent(w.successRate)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.truncated && (
              <p className="text-muted-foreground mt-3 text-xs">
                Showing the 20 most active workflows. The totals above count every run.
              </p>
            )}
          </ChartCard>
        </>
      )}
    </div>
  );
}
