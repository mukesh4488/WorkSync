import { RotateCcw } from 'lucide-react';
import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Pick } from '@/features/automations/automation-parts';
import { useOrg } from '@/features/organizations/org-context';
import { useWorkspaces } from '@/features/organizations/use-organizations';
import { useProjects } from '@/features/projects/use-projects';
import { QueryBoundary } from './analytics-charts';
import {
  daysIn,
  filterProblem,
  isDefaultRange,
  lastDays,
  PRESETS,
  readFilters,
  readTab,
  toAnalyticsQuery,
  writeFilters,
  type AnalyticsFilters,
  type AnalyticsTab,
} from './analytics-filters';
import {
  SprintCards,
  SprintsPanel,
  TaskCards,
  TasksPanel,
  WorkflowCards,
  WorkflowsPanel,
} from './analytics-panels';
import { useSprintAnalytics, useTaskAnalytics, useWorkflowAnalytics } from './use-analytics';

const ALL = '__all__';

function Section({
  title,
  detailsLabel,
  onDetails,
  children,
}: {
  title: string;
  detailsLabel: string;
  onDetails: () => void;
  children: React.ReactNode;
}) {
  return (
    <section aria-label={title} className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-muted-foreground text-sm font-semibold tracking-wide uppercase">
          {title}
        </h2>
        <Button variant="ghost" size="sm" onClick={onDetails}>
          {detailsLabel}
        </Button>
      </div>
      {children}
    </section>
  );
}

export function AnalyticsPage() {
  const { org, basePath } = useOrg();
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => readFilters(params), [params]);
  const tab = readTab(params);
  const workspaces = useWorkspaces(org.id);
  const projects = useProjects(org.id, {});

  const set = (next: Partial<AnalyticsFilters>, nextTab: AnalyticsTab = tab) =>
    setParams(writeFilters({ ...filters, ...next }, nextTab), { replace: true });

  const projectList = projects.data ?? [];
  const visibleProjects = projectList.filter(
    (p) => !filters.workspaceId || p.workspaceId === filters.workspaceId,
  );
  const problem = filterProblem(filters, projectList);
  const valid = problem === null;
  const query = useMemo(() => toAnalyticsQuery(filters), [filters]);
  const on = (kind: AnalyticsTab) => valid && (tab === 'overview' || tab === kind);
  const tasks = useTaskAnalytics(org.id, query, on('tasks'));
  const sprints = useSprintAnalytics(org.id, query, on('sprints'));
  const flows = useWorkflowAnalytics(org.id, query, on('automations'));

  const days = daysIn(filters.from, filters.to);
  const customised =
    !isDefaultRange(filters) || Boolean(filters.workspaceId) || Boolean(filters.projectId);

  const changeWorkspace = (value: string) => {
    const workspaceId = value === ALL ? '' : value;
    // A project from another workspace would be an impossible combination: drop it.
    const keep = projectList.find((p) => p.id === filters.projectId);
    set({
      workspaceId,
      projectId: keep && workspaceId && keep.workspaceId !== workspaceId ? '' : filters.projectId,
    });
  };

  return (
    <>
      <PageHeader
        title="Analytics"
        description="Progress, sprints and automations, calculated from your real data."
        breadcrumbs={[{ label: org.name, to: `${basePath}/dashboard` }, { label: 'Analytics' }]}
      />

      <section aria-label="Filters" className="bg-card mb-6 rounded-xl border p-4">
        <div className="flex flex-wrap items-center gap-2">
          {PRESETS.map((p) => {
            const range = lastDays(p.days);
            const active = filters.from === range.from && filters.to === range.to;
            return (
              <Button
                key={p.days}
                size="sm"
                variant={active ? 'default' : 'outline'}
                aria-pressed={active}
                onClick={() => set(range)}
              >
                {p.label}
              </Button>
            );
          })}
          {customised && (
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto"
              onClick={() => setParams(writeFilters(readFilters(new URLSearchParams()), tab))}
            >
              <RotateCcw className="size-3.5" aria-hidden /> Reset filters
            </Button>
          )}
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-1">
            <Label htmlFor="analytics-from">From</Label>
            <Input
              id="analytics-from"
              type="date"
              value={filters.from}
              max={filters.to}
              onChange={(e) => e.target.value && set({ from: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="analytics-to">To</Label>
            <Input
              id="analytics-to"
              type="date"
              value={filters.to}
              min={filters.from}
              onChange={(e) => e.target.value && set({ to: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <p aria-hidden className="text-sm leading-none font-medium">
              Workspace
            </p>
            <Pick
              label="Workspace"
              value={filters.workspaceId || ALL}
              onChange={changeWorkspace}
              options={[
                { value: ALL, label: 'All workspaces' },
                ...(workspaces.data ?? []).map((w) => ({ value: w.id, label: w.name })),
              ]}
            />
          </div>
          <div className="space-y-1">
            <p aria-hidden className="text-sm leading-none font-medium">
              Project
            </p>
            <Pick
              label="Project"
              value={filters.projectId || ALL}
              onChange={(v) => set({ projectId: v === ALL ? '' : v })}
              options={[
                { value: ALL, label: 'All projects' },
                ...visibleProjects.map((p) => ({ value: p.id, label: `${p.key} · ${p.name}` })),
              ]}
            />
          </div>
        </div>
        {problem ? (
          <p role="alert" className="text-destructive mt-3 text-sm">
            {problem}{' '}
            {problem.startsWith('That project') && (
              <Button
                variant="link"
                size="sm"
                className="h-auto p-0"
                onClick={() => set({ projectId: '' })}
              >
                Clear the project filter
              </Button>
            )}
          </p>
        ) : (
          <p className="text-muted-foreground mt-3 text-xs">
            {days} {days === 1 ? 'day' : 'days'}, both dates included (UTC). Every report below uses
            the same filters.
          </p>
        )}
      </section>

      {valid ? (
        <Tabs value={tab} onValueChange={(v) => set({}, v as AnalyticsTab)}>
          <TabsList className="mb-4 flex-wrap">
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="tasks">Tasks</TabsTrigger>
            <TabsTrigger value="sprints">Sprints</TabsTrigger>
            <TabsTrigger value="automations">Automations</TabsTrigger>
          </TabsList>

          <TabsContent value="overview" className="space-y-8">
            <Section title="Tasks" detailsLabel="Task analytics" onDetails={() => set({}, 'tasks')}>
              <QueryBoundary query={tasks} what="task analytics">
                {(data) => <TaskCards data={data} />}
              </QueryBoundary>
              <p className="text-muted-foreground text-xs">
                Totals, open, completed and overdue are counted as the tasks are today. The average
                days to complete follows the date range.
              </p>
            </Section>
            <Section
              title="Sprints"
              detailsLabel="Sprint analytics"
              onDetails={() => set({}, 'sprints')}
            >
              <QueryBoundary query={sprints} what="sprint analytics">
                {(data) => <SprintCards data={data} />}
              </QueryBoundary>
            </Section>
            <Section
              title="Automations"
              detailsLabel="Automation analytics"
              onDetails={() => set({}, 'automations')}
            >
              <QueryBoundary query={flows} what="automation analytics">
                {(data) => <WorkflowCards data={data} />}
              </QueryBoundary>
            </Section>
          </TabsContent>
          <TabsContent value="tasks">
            <QueryBoundary query={tasks} what="task analytics">
              {(data) => <TasksPanel data={data} />}
            </QueryBoundary>
          </TabsContent>
          <TabsContent value="sprints">
            <QueryBoundary query={sprints} what="sprint analytics">
              {(data) => (
                <SprintsPanel
                  data={data}
                  basePath={basePath}
                  projectFiltered={Boolean(filters.projectId)}
                />
              )}
            </QueryBoundary>
          </TabsContent>
          <TabsContent value="automations">
            <QueryBoundary query={flows} what="automation analytics">
              {(data) => <WorkflowsPanel data={data} basePath={basePath} />}
            </QueryBoundary>
          </TabsContent>
        </Tabs>
      ) : (
        <p className="text-muted-foreground py-8 text-center text-sm">
          Fix the filters above to see the analytics.
        </p>
      )}
    </>
  );
}
