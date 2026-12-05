import { AiRisksPanel, AiSummaryPanel } from '@/features/ai/ai-panels';
import { TASK_PRIORITIES, TASK_STATUS_ORDER } from '@worksync/shared';
import { CalendarDays, Users } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { formatDay, initials, PRIORITY_LABELS, STATUS_DOT, STATUS_LABELS } from '@/lib/task-meta';
import { cn } from '@/lib/utils';
import { ActivityList } from './activity-feed';
import { useProjectCtx } from './project-context';
import { useProjectActivity, useProjectMembers } from './use-projects';

function Stat({ label, value, tone }: { label: string; value: string | number; tone?: 'danger' }) {
  return (
    <Card>
      <CardContent className="pt-6">
        <p
          className={cn(
            'text-3xl font-semibold tracking-tight',
            tone === 'danger' && Number(value) > 0 && 'text-red-600',
          )}
        >
          {value}
        </p>
        <p className="text-muted-foreground text-sm">{label}</p>
      </CardContent>
    </Card>
  );
}

function Bars({ rows }: { rows: { label: string; value: number; color: string }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="space-y-2">
      {rows.map((r) => (
        <li key={r.label} className="grid grid-cols-[7rem_1fr_2rem] items-center gap-3 text-sm">
          <span className="text-muted-foreground">{r.label}</span>
          <span className="bg-muted h-2 overflow-hidden rounded-full">
            <span
              className={cn('block h-full rounded-full', r.color)}
              style={{ width: `${(r.value / max) * 100}%` }}
            />
          </span>
          <span className="text-right tabular-nums">{r.value}</span>
        </li>
      ))}
    </ul>
  );
}

const PRIORITY_BAR: Record<string, string> = {
  LOW: 'bg-slate-400',
  MEDIUM: 'bg-blue-500',
  HIGH: 'bg-orange-500',
  CRITICAL: 'bg-red-500',
};

export function OverviewPage() {
  const { org, basePath } = useOrg();
  const { project } = useProjectCtx();
  const { stats } = project;
  const { data: members } = useProjectMembers(org.id, project.id);
  const { data: activity, isPending } = useProjectActivity(org.id, project.id, 1);

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Total tasks" value={stats.total} />
        <Stat label="Open" value={stats.open} />
        <Stat label="Completed" value={stats.completed} />
        <Stat label="Overdue" value={stats.overdue} tone="danger" />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Progress</CardTitle>
          <CardDescription>
            Completed tasks ÷ all tasks except cancelled ones (cancelled work will never be done, so
            it is not counted).
          </CardDescription>
        </CardHeader>
        <CardContent>
          {stats.progress === null ? (
            <p className="text-muted-foreground text-sm">No tasks to measure yet.</p>
          ) : (
            <div className="flex items-center gap-4">
              <Progress
                value={stats.progress}
                className="h-3"
                aria-label={`Project progress ${stats.progress}%`}
              />
              <span className="text-lg font-semibold tabular-nums">{stats.progress}%</span>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <AiSummaryPanel kind="project" id={project.id} />
        <AiRisksPanel projectId={project.id} />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Tasks by status</CardTitle>
          </CardHeader>
          <CardContent>
            <Bars
              rows={TASK_STATUS_ORDER.map((s) => ({
                label: STATUS_LABELS[s],
                value: stats.byStatus[s],
                color: STATUS_DOT[s],
              }))}
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Tasks by priority</CardTitle>
          </CardHeader>
          <CardContent>
            <Bars
              rows={TASK_PRIORITIES.map((p) => ({
                label: PRIORITY_LABELS[p],
                value: stats.byPriority[p],
                color: PRIORITY_BAR[p]!,
              }))}
            />
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <Card>
          <CardHeader>
            <CardTitle>Recent activity</CardTitle>
          </CardHeader>
          <CardContent>
            {isPending ? (
              <Skeleton className="h-20 w-full" />
            ) : (
              <ActivityList items={(activity?.items ?? []).slice(0, 8)} />
            )}
            <Link
              to={`${basePath}/projects/${project.id}/activity`}
              className="text-primary mt-4 inline-block text-sm hover:underline"
            >
              See all activity
            </Link>
          </CardContent>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>Details</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <p className="flex items-center gap-2">
                <CalendarDays className="text-muted-foreground size-4" aria-hidden />
                {project.startDate ? formatDay(project.startDate) : 'No start date'} →{' '}
                {project.dueDate ? formatDay(project.dueDate) : 'no due date'}
              </p>
              <p className="flex items-center gap-2">
                <Users className="text-muted-foreground size-4" aria-hidden />
                {project.memberCount} team member{project.memberCount === 1 ? '' : 's'}
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Team</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2">
                {members?.map((m) => (
                  <li key={m.user.id} className="flex items-center gap-2 text-sm">
                    <Avatar className="size-7">
                      <AvatarFallback className="bg-accent text-accent-foreground text-[10px] font-semibold">
                        {initials(m.user.name)}
                      </AvatarFallback>
                    </Avatar>
                    {m.user.name}
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
