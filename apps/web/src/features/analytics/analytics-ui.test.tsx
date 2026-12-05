import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  OrganizationSummary,
  SprintAnalyticsDto,
  SprintAnalyticsRow,
  TaskAnalyticsDto,
  WorkflowAnalyticsDto,
} from '@worksync/shared';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NAV_ITEMS } from '@/components/layout/nav-config';
import { buildOrgContext, OrgContext } from '@/features/organizations/org-context';
import { ApiError } from '@/lib/api';
import { analyticsApi } from './analytics-api';
import {
  daysIn,
  filterProblem,
  formatDuration,
  lastDays,
  readFilters,
  toAnalyticsQuery,
  writeFilters,
} from './analytics-filters';
import { AnalyticsPage } from './analytics-page';

vi.mock('./analytics-api', () => ({
  analyticsApi: { tasks: vi.fn(), sprints: vi.fn(), workflows: vi.fn() },
}));
const W1 = '0190d0a0-0000-7000-8000-0000000000a1';
const W2 = '0190d0a0-0000-7000-8000-0000000000a2';
const P1 = '0190d0a0-0000-7000-8000-0000000000b1'; // in W1
const P2 = '0190d0a0-0000-7000-8000-0000000000b2'; // in W2
// stable references: the page memoises on them
const mocks = vi.hoisted(() => ({
  workspaces: [] as { id: string; name: string }[],
  projects: [] as { id: string; workspaceId: string; key: string; name: string }[],
}));
vi.mock('@/features/organizations/use-organizations', () => ({
  useWorkspaces: () => ({ data: mocks.workspaces }),
}));
vi.mock('@/features/projects/use-projects', () => ({
  useProjects: () => ({ data: mocks.projects }),
}));

beforeAll(() => {
  Element.prototype.scrollIntoView = () => undefined;
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => undefined;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});
beforeEach(() => {
  vi.resetAllMocks();
  mocks.workspaces = [
    { id: W1, name: 'Platform' },
    { id: W2, name: 'Mobile' },
  ];
  mocks.projects = [
    { id: P1, workspaceId: W1, key: 'API', name: 'Backend' },
    { id: P2, workspaceId: W2, key: 'APP', name: 'Phone app' },
  ];
});

const api = vi.mocked(analyticsApi);
const range = lastDays(30);
const scope = { workspaceId: null, projectId: null, ...range };

const tasks = (over: Partial<TaskAnalyticsDto> = {}): TaskAnalyticsDto => ({
  scope,
  summary: { total: 10, open: 6, completed: 3, cancelled: 1, overdue: 2, completionRate: 33 },
  byStatus: { BACKLOG: 1, TODO: 2, IN_PROGRESS: 2, IN_REVIEW: 1, COMPLETED: 3, CANCELLED: 1 },
  byPriority: { LOW: 1, MEDIUM: 5, HIGH: 3, CRITICAL: 1 },
  workload: {
    people: [
      { userId: 'u1', name: 'Ada Lovelace', open: 4, overdue: 1 },
      { userId: 'u2', name: 'Grace Hopper', open: 1, overdue: 0 },
    ],
    unassigned: 2,
    truncated: false,
  },
  series: [
    { date: '2026-12-01', created: 2, completed: 0 },
    { date: '2026-12-02', created: 1, completed: 3 },
    { date: '2026-12-03', created: 0, completed: 0 },
  ],
  cycle: { completedInRange: 3, averageDays: 4.5 },
  ...over,
});
const sprintRow = (over: Partial<SprintAnalyticsRow> = {}): SprintAnalyticsRow => ({
  id: 's1',
  name: 'Sprint Alpha',
  workspaceId: W1,
  status: 'COMPLETED',
  startDate: '2026-11-25',
  endDate: '2026-12-02',
  completedAt: '2026-12-02T10:00:00.000Z',
  tasks: { planned: 5, completed: 4 },
  points: { planned: 20, completed: 13 },
  completionRate: 80,
  carriedOver: 1,
  dropped: 0,
  scopeChange: { added: 1, removed: 0 },
  ...over,
});
const sprints = (over: Partial<SprintAnalyticsDto> = {}): SprintAnalyticsDto => ({
  scope,
  counts: { total: 2, planned: 0, active: 1, completed: 1 },
  completed: {
    tasksPlanned: 5,
    tasksCompleted: 4,
    completionRate: 80,
    pointsPlanned: 20,
    pointsCompleted: 13,
    averageVelocityPoints: 13,
    averageVelocityTasks: 4,
    carriedOver: 1,
    dropped: 0,
  },
  sprints: [
    sprintRow(),
    sprintRow({
      id: 's2',
      name: 'Sprint Beta',
      status: 'ACTIVE',
      completedAt: null,
      tasks: { planned: 0, completed: 0 },
      points: { planned: 0, completed: 0 },
      completionRate: null,
      carriedOver: null,
      dropped: null,
      scopeChange: null,
    }),
  ],
  truncated: false,
  ...over,
});
const flows = (over: Partial<WorkflowAnalyticsDto> = {}): WorkflowAnalyticsDto => ({
  scope,
  summary: {
    total: 12,
    byStatus: { QUEUED: 1, RUNNING: 0, SUCCEEDED: 6, FAILED: 3, SKIPPED: 2 },
    finished: 9,
    successRate: 67,
    failureRate: 33,
    duration: { averageMs: 2500, measured: 9 },
  },
  workflows: [
    {
      workflowId: 'w1',
      name: 'Notify on create',
      total: 12,
      succeeded: 6,
      failed: 3,
      skipped: 2,
      successRate: 67,
    },
  ],
  truncated: false,
  series: [
    { date: '2026-12-01', total: 5, succeeded: 4, failed: 1, skipped: 0 },
    { date: '2026-12-02', total: 7, succeeded: 2, failed: 2, skipped: 2 },
  ],
  ...over,
});
const emptyFlows = (): WorkflowAnalyticsDto =>
  flows({
    summary: {
      total: 0,
      byStatus: { QUEUED: 0, RUNNING: 0, SUCCEEDED: 0, FAILED: 0, SKIPPED: 0 },
      finished: 0,
      successRate: null,
      failureRate: null,
      duration: { averageMs: null, measured: 0 },
    },
    workflows: [],
    series: [],
  });

function Probe() {
  const l = useLocation();
  return <p data-testid="where">{l.search}</p>;
}
function show(search = '', role: OrganizationSummary['role'] = 'MEMBER') {
  const org: OrganizationSummary = {
    id: 'org-1',
    name: 'Acme',
    slug: 'acme',
    role,
    createdAt: new Date().toISOString(),
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <OrgContext.Provider value={buildOrgContext(org)}>
        <MemoryRouter initialEntries={[`/o/acme/analytics${search}`]}>
          <Routes>
            <Route
              path="/o/acme/analytics"
              element={
                <>
                  <AnalyticsPage />
                  <Probe />
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      </OrgContext.Provider>
    </QueryClientProvider>,
  );
}
const happy = () => {
  api.tasks.mockResolvedValue(tasks());
  api.sprints.mockResolvedValue(sprints());
  api.workflows.mockResolvedValue(flows());
};
const choose = async (name: string, option: string | RegExp) => {
  await userEvent.click(screen.getByRole('combobox', { name }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
};
const lastCall = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls.at(-1)?.[1];

describe('filter helpers', () => {
  it('defaults to the last 30 days and keeps the address short', () => {
    const f = readFilters(new URLSearchParams(), '2026-12-10');
    expect(f).toEqual({ from: '2026-11-11', to: '2026-12-10', workspaceId: '', projectId: '' });
    expect(daysIn(f.from, f.to)).toBe(30);
    expect(writeFilters(f, 'overview', '2026-12-10').toString()).toBe('');
    expect(
      writeFilters({ ...f, workspaceId: W1, from: '2026-12-01' }, 'tasks', '2026-12-10').toString(),
    ).toBe(`tab=tasks&from=2026-12-01&workspace=${W1}`);
  });
  it('ignores malformed values in the address', () => {
    const f = readFilters(
      new URLSearchParams('from=yesterday&to=2026-13-45&workspace=abc&project=%3Cx%3E'),
      '2026-12-10',
    );
    expect(f).toEqual({ from: '2026-11-11', to: '2026-12-10', workspaceId: '', projectId: '' });
  });
  it('explains an impossible combination, and sends only what is set', () => {
    const base = { from: '2026-12-01', to: '2026-12-07', workspaceId: '', projectId: '' };
    expect(filterProblem(base, [])).toBeNull();
    expect(filterProblem({ ...base, from: '2026-12-09' }, [])).toMatch(/start date is after/i);
    expect(filterProblem({ ...base, from: '2025-01-01' }, [])).toMatch(/at most 366/);
    expect(filterProblem({ ...base, from: '2025-12-07' }, [])).toBeNull(); // 366 days: allowed
    const f = { ...base, workspaceId: W2, projectId: P1 };
    expect(filterProblem(f, mocks.projects)).toMatch(/not in the selected workspace/i);
    expect(toAnalyticsQuery(base)).toEqual({ from: '2026-12-01', to: '2026-12-07' });
  });
  it('formats durations in plain words', () => {
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(0)).toBe('0 ms');
    expect(formatDuration(850)).toBe('850 ms');
    expect(formatDuration(2500)).toBe('2.5 s');
    expect(formatDuration(125_000)).toBe('2 min 5 s');
    expect(formatDuration(3_900_000)).toBe('1 h 5 min');
  });
  it('is listed in the sidebar as a real page, not "coming later"', () => {
    const item = NAV_ITEMS.find((i) => i.to === '/analytics');
    expect(item?.status).toBe('ready');
  });
});

describe('overview', () => {
  it('shows loading, then real numbers from all three reports', async () => {
    happy();
    show();
    expect(screen.getAllByRole('status', { name: /loading/i }).length).toBeGreaterThan(0);

    const t = await screen.findByRole('region', { name: 'Task summary' });
    expect(within(t).getByText('Total tasks').nextElementSibling).toHaveTextContent('10');
    expect(within(t).getByText('Open').nextElementSibling).toHaveTextContent('6');
    expect(within(t).getByText('Completed').nextElementSibling).toHaveTextContent('3');
    expect(within(t).getByText('Overdue').nextElementSibling).toHaveTextContent('2');
    expect(within(t).getByText('Completion rate').nextElementSibling).toHaveTextContent('33%');
    expect(within(t).getByText('Average days to complete').nextElementSibling).toHaveTextContent(
      '4.5 days',
    );

    const s = await screen.findByRole('region', { name: 'Sprint summary' });
    expect(within(s).getByText('Average velocity').nextElementSibling).toHaveTextContent('13 pts');
    expect(within(s).getByText('Carried over / dropped').nextElementSibling).toHaveTextContent(
      '1 / 0',
    );
    const a = await screen.findByRole('region', { name: 'Automation summary' });
    expect(within(a).getByText('Executions').nextElementSibling).toHaveTextContent('12');
    expect(within(a).getByText('Average duration').nextElementSibling).toHaveTextContent('2.5 s');
    expect(within(a).getByText('Success rate').nextElementSibling).toHaveTextContent('67%');
  });

  it('asks all three reports with the same default last-30-days range, nothing else', async () => {
    happy();
    show();
    await screen.findByRole('region', { name: 'Automation summary' });
    for (const fn of [api.tasks, api.sprints, api.workflows]) {
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn).toHaveBeenCalledWith('org-1', range);
    }
  });

  it('says why a number is missing instead of showing 0', async () => {
    api.tasks.mockResolvedValue(
      tasks({
        summary: {
          total: 0,
          open: 0,
          completed: 0,
          cancelled: 0,
          overdue: 0,
          completionRate: null,
        },
        cycle: { completedInRange: 0, averageDays: null },
      }),
    );
    api.sprints.mockResolvedValue(
      sprints({
        counts: { total: 0, planned: 0, active: 0, completed: 0 },
        sprints: [],
        completed: {
          tasksPlanned: 0,
          tasksCompleted: 0,
          completionRate: null,
          pointsPlanned: 0,
          pointsCompleted: 0,
          averageVelocityPoints: null,
          averageVelocityTasks: null,
          carriedOver: 0,
          dropped: 0,
        },
      }),
    );
    api.workflows.mockResolvedValue(emptyFlows());
    show();
    const t = await screen.findByRole('region', { name: 'Task summary' });
    expect(within(t).getByText('Completion rate').nextElementSibling).toHaveTextContent('—');
    expect(within(t).getByText(/no tasks yet, so there is no rate/i)).toBeInTheDocument();
    expect(within(t).getByText(/no task was completed in this date range/i)).toBeInTheDocument();
    const s = await screen.findByRole('region', { name: 'Sprint summary' });
    expect(within(s).getAllByText(/no sprint finished in this date range/i).length).toBe(5);
    const a = await screen.findByRole('region', { name: 'Automation summary' });
    expect(within(a).getAllByText(/no run has finished/i).length).toBe(2);
    expect(within(a).getByText(/no finished run has both a start and an end time/i)).toBeVisible();
  });

  it('one failing report does not hide the others, and Retry reloads only it', async () => {
    api.tasks.mockResolvedValue(tasks());
    api.sprints.mockRejectedValueOnce(new ApiError(500, 'boom')).mockResolvedValue(sprints());
    api.workflows.mockResolvedValue(flows());
    show();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/could not load sprint analytics/i);
    expect(screen.getByRole('region', { name: 'Task summary' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Automation summary' })).toBeInTheDocument();

    await userEvent.click(within(alert).getByRole('button', { name: /retry/i }));
    expect(await screen.findByRole('region', { name: 'Sprint summary' })).toBeInTheDocument();
    expect(api.sprints).toHaveBeenCalledTimes(2);
    expect(api.tasks).toHaveBeenCalledTimes(1);
    expect(api.workflows).toHaveBeenCalledTimes(1);
  });

  it('a person without access gets a clear message and no retry loop', async () => {
    api.tasks.mockRejectedValue(new ApiError(403, 'Forbidden'));
    api.sprints.mockRejectedValue(new ApiError(403, 'Forbidden'));
    api.workflows.mockRejectedValue(new ApiError(403, 'Forbidden'));
    show();
    const alerts = await screen.findAllByRole('alert');
    expect(alerts).toHaveLength(3);
    expect(alerts[0]).toHaveTextContent(/do not have access to task analytics/i);
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });
});

describe('task analytics', () => {
  it('shows status and priority breakdowns, workload, trend and cycle time from the data', async () => {
    happy();
    show('?tab=tasks');
    const status = await screen.findByRole('list', { name: 'Tasks by status' });
    expect(within(status).getByText('In Progress').parentElement).toHaveTextContent('2');
    expect(within(status).getAllByRole('listitem')).toHaveLength(6);
    expect(within(status).getByTitle('Completed: 3')).toBeInTheDocument();
    const priority = screen.getByRole('list', { name: 'Tasks by priority' });
    expect(within(priority).getByTitle('Medium: 5')).toBeInTheDocument();

    const load = screen.getByRole('list', { name: 'Open tasks per person' });
    expect(within(load).getByText('Ada Lovelace').parentElement).toHaveTextContent('4 · 1 overdue');
    expect(within(load).getByText('Unassigned').parentElement).toHaveTextContent('2');

    const trend = screen.getByRole('img', { name: /tasks created and completed per day/i });
    expect(trend).toHaveAccessibleName(/3 created, 3 completed/i);
    expect(screen.getByText('Cycle time')).toBeInTheDocument();
    expect(screen.getByText(/average days from creation to completion/i)).toBeInTheDocument();
    // the other reports are not requested on this tab
    expect(api.sprints).not.toHaveBeenCalled();
    expect(api.workflows).not.toHaveBeenCalled();
  });

  it('labels snapshot numbers and activity numbers differently', async () => {
    happy();
    show('?tab=tasks');
    await screen.findByRole('list', { name: 'Tasks by status' });
    expect(screen.getAllByText(/the date range does not change this/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/what happened inside the date range/i).length).toBeGreaterThan(0);
  });

  it('handles an empty organization without charts of zeros', async () => {
    api.tasks.mockResolvedValue(
      tasks({
        summary: {
          total: 0,
          open: 0,
          completed: 0,
          cancelled: 0,
          overdue: 0,
          completionRate: null,
        },
        byStatus: { BACKLOG: 0, TODO: 0, IN_PROGRESS: 0, IN_REVIEW: 0, COMPLETED: 0, CANCELLED: 0 },
        byPriority: { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 },
        workload: { people: [], unassigned: 0, truncated: false },
        series: [{ date: '2026-12-01', created: 0, completed: 0 }],
        cycle: { completedInRange: 0, averageDays: null },
      }),
    );
    show('?tab=tasks');
    expect(await screen.findAllByText('No tasks match these filters.')).toHaveLength(2);
    expect(screen.getByText(/no open tasks/i)).toBeInTheDocument();
    expect(screen.getByText(/no task was created or completed in this date range/i)).toBeVisible();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('tells when the workload list was cut', async () => {
    api.tasks.mockResolvedValue(
      tasks({ workload: { people: tasks().workload.people, unassigned: 0, truncated: true } }),
    );
    show('?tab=tasks');
    expect(await screen.findByText(/20 people with the most open tasks/i)).toBeInTheDocument();
  });

  it('the trend can be read day by day with the keyboard', async () => {
    happy();
    show('?tab=tasks');
    const group = await screen.findByRole('group', { name: /left and right arrow keys/i });
    group.focus();
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('Created: 1');
    expect(tip).toHaveTextContent('Completed: 3');
    fireEvent.keyDown(group, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    // the same data as a table for screen readers
    const table = screen.getByRole('table', { name: /created and completed per day data/i });
    expect(within(table).getAllByRole('row')).toHaveLength(4);
  });
});

describe('sprint analytics', () => {
  it('shows summary, planned vs completed, velocity and one history row per sprint', async () => {
    happy();
    show('?tab=sprints');
    const cards = await screen.findByRole('region', { name: 'Sprint summary' });
    expect(within(cards).getByText('Sprint completion rate').nextElementSibling).toHaveTextContent(
      '80%',
    );
    expect(within(cards).getByText('Tasks completed').nextElementSibling).toHaveTextContent(
      '4 of 5',
    );
    expect(within(cards).getByText('Points completed').nextElementSibling).toHaveTextContent(
      '13 of 20',
    );
    expect(within(cards).getByText('Sprints in range').nextElementSibling).toHaveTextContent('2');

    const planned = screen.getByRole('list', { name: /planned and completed tasks per sprint/i });
    expect(within(planned).getAllByRole('listitem')).toHaveLength(1); // Beta has no tasks yet
    expect(within(planned).getByTitle('Sprint Alpha: 4 of 5 (80%)')).toBeInTheDocument();
    const velocity = screen.getByRole('list', { name: /points completed per finished sprint/i });
    expect(within(velocity).getByTitle('Sprint Alpha: 13 of 20 pts')).toBeInTheDocument();

    const table = screen.getByRole('table', { name: /sprints in the selected date range/i });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(within(rows[1]!).getByRole('link', { name: 'Sprint Alpha' })).toHaveAttribute(
      'href',
      '/o/acme/sprints/s1',
    );
    expect(rows[1]).toHaveTextContent('4 / 5');
    expect(rows[1]).toHaveTextContent('13 / 20');
    // an active sprint: no rate yet, and carry-over is only known at the end
    expect(rows[2]).toHaveTextContent('Sprint Beta');
    expect(within(rows[2]!).getByTitle('No tasks planned')).toHaveTextContent('—');
    expect(within(rows[2]!).getAllByTitle('Known when the sprint is completed')).toHaveLength(2);
  });

  it('says so when no sprint overlaps the range, and when the list was cut', async () => {
    api.sprints.mockResolvedValueOnce(
      sprints({
        counts: { total: 0, planned: 0, active: 0, completed: 0 },
        sprints: [],
        completed: { ...sprints().completed, completionRate: null, averageVelocityPoints: null },
      }),
    );
    const view = show('?tab=sprints');
    expect(await screen.findByText(/no sprint overlaps this date range/i)).toBeInTheDocument();
    view.unmount();

    api.sprints.mockResolvedValueOnce(sprints({ truncated: true }));
    show('?tab=sprints');
    expect(await screen.findByText(/showing the first 200 sprints/i)).toBeInTheDocument();
  });

  it('explains that a project filter counts only that project’s tasks', async () => {
    happy();
    show(`?tab=sprints&project=${P1}`);
    expect(await screen.findByText(/only the chosen project’s tasks are counted/i)).toBeVisible();
    expect(lastCall(api.sprints)).toMatchObject({ projectId: P1 });
  });
});

describe('workflow analytics', () => {
  it('shows totals, statuses, rates, duration, daily trend and per-workflow rows', async () => {
    happy();
    show('?tab=automations');
    const cards = await screen.findByRole('region', { name: 'Automation summary' });
    expect(within(cards).getByText('Executions').nextElementSibling).toHaveTextContent('12');
    expect(within(cards).getByText('Failure rate').nextElementSibling).toHaveTextContent('33%');
    expect(within(cards).getByText(/9 runs measured/)).toBeInTheDocument();

    const statuses = screen.getByRole('list', { name: 'Executions by status' });
    expect(within(statuses).getByTitle('Succeeded: 6')).toBeInTheDocument();
    expect(within(statuses).getByTitle('Failed: 3')).toBeInTheDocument();
    expect(within(statuses).getByTitle('Skipped (conditions not met): 2')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /executions per day/i })).toHaveAccessibleName(
      /12 all, 6 succeeded, 3 failed/i,
    );
    const table = screen.getByRole('table', { name: /executions per workflow/i });
    expect(within(table).getByRole('link', { name: 'Notify on create' })).toHaveAttribute(
      'href',
      '/o/acme/automations/w1/history',
    );
    expect(api.tasks).not.toHaveBeenCalled();
  });

  it('shows the empty state when nothing ran', async () => {
    api.workflows.mockResolvedValue(emptyFlows());
    show('?tab=automations');
    expect(await screen.findByText(/no automation ran in this date range/i)).toBeInTheDocument();
    expect(screen.getAllByText(/no run has finished in this date range yet/i)).toHaveLength(2);
  });

  it('shows an error with Retry', async () => {
    api.workflows.mockRejectedValueOnce(new Error('down')).mockResolvedValue(flows());
    show('?tab=automations');
    await userEvent.click(await screen.findByRole('button', { name: /retry/i }));
    expect(await screen.findByRole('region', { name: 'Automation summary' })).toBeInTheDocument();
  });
});

describe('filters', () => {
  it('a preset changes the range for every report and the address', async () => {
    happy();
    show();
    await screen.findByRole('region', { name: 'Automation summary' });
    await userEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    const seven = lastDays(7);
    await waitFor(() => {
      for (const fn of [api.tasks, api.sprints, api.workflows]) expect(lastCall(fn)).toEqual(seven);
    });
    expect(screen.getByRole('button', { name: 'Last 7 days' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('where')).toHaveTextContent(`from=${seven.from}`);
  });

  it('typed dates, workspace and project reach all three reports', async () => {
    happy();
    show();
    await screen.findByRole('region', { name: 'Automation summary' });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-12-07' } });
    await choose('Workspace', 'Platform');
    await choose('Project', /Backend/);
    const expected = { from: '2026-12-01', to: '2026-12-07', workspaceId: W1, projectId: P1 };
    await waitFor(() => {
      for (const fn of [api.tasks, api.sprints, api.workflows])
        expect(lastCall(fn)).toEqual(expected);
    });
    expect(screen.getByTestId('where')).toHaveTextContent(`workspace=${W1}&project=${P1}`);
  });

  it('the project list follows the workspace, and a project from another workspace is dropped', async () => {
    happy();
    show(`?workspace=${W1}&project=${P1}`);
    await screen.findByRole('region', { name: 'Automation summary' });
    expect(lastCall(api.tasks)).toMatchObject({ workspaceId: W1, projectId: P1 });

    await userEvent.click(screen.getByRole('combobox', { name: 'Project' }));
    expect(await screen.findByRole('option', { name: /Backend/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Phone app/ })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');

    await choose('Workspace', 'Mobile');
    await waitFor(() => expect(lastCall(api.tasks)).toEqual({ ...range, workspaceId: W2 }));
    expect(screen.getByRole('combobox', { name: 'Project' })).toHaveTextContent('All projects');
  });

  it('refuses an impossible combination in the address, explains it, and can fix it', async () => {
    happy();
    show(`?workspace=${W2}&project=${P1}`);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /project is not in the selected workspace/i,
    );
    expect(api.tasks).not.toHaveBeenCalled();
    expect(screen.getByText(/fix the filters above/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /clear the project filter/i }));
    await screen.findByRole('region', { name: 'Task summary' });
    expect(lastCall(api.tasks)).toEqual({ ...range, workspaceId: W2 });
  });

  it('refuses a backwards or too-long range without calling the server', async () => {
    happy();
    show('?from=2026-12-09&to=2026-12-01');
    expect(await screen.findByRole('alert')).toHaveTextContent(/start date is after the end date/i);
    expect(api.tasks).not.toHaveBeenCalled();
    expect(api.sprints).not.toHaveBeenCalled();
    expect(api.workflows).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
    await screen.findByRole('region', { name: 'Task summary' });
    expect(lastCall(api.tasks)).toEqual({ from: '2026-11-01', to: '2026-12-01' });
  });

  it('refuses a range over 366 days', async () => {
    happy();
    show('?from=2025-01-01&to=2026-12-01');
    expect(await screen.findByRole('alert')).toHaveTextContent(/at most 366 days/i);
    expect(api.tasks).not.toHaveBeenCalled();
  });

  it('keeps the filters when changing tabs, and reuses data already loaded', async () => {
    happy();
    show(`?workspace=${W1}&from=2026-12-01&to=2026-12-07`);
    await screen.findByRole('region', { name: 'Task summary' });
    await userEvent.click(screen.getByRole('tab', { name: 'Sprints' }));
    await screen.findByRole('table', { name: /sprints in the selected date range/i });
    expect(lastCall(api.sprints)).toEqual({
      from: '2026-12-01',
      to: '2026-12-07',
      workspaceId: W1,
    });
    expect(screen.getByTestId('where')).toHaveTextContent('tab=sprints');
    expect(screen.getByTestId('where')).toHaveTextContent(`workspace=${W1}`);
    expect(api.sprints).toHaveBeenCalledTimes(1); // came from the overview's request
    expect(screen.getByLabelText('From')).toHaveValue('2026-12-01');
  });

  it('"Details" buttons open the matching tab; Reset restores the defaults', async () => {
    happy();
    show(`?workspace=${W1}`);
    await screen.findByRole('region', { name: 'Task summary' });
    await userEvent.click(screen.getByRole('button', { name: 'Automation analytics' }));
    expect(await screen.findByRole('list', { name: 'Executions by status' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /reset filters/i }));
    await waitFor(() => expect(lastCall(api.workflows)).toEqual(range));
    expect(screen.queryByRole('button', { name: /reset filters/i })).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Workspace' })).toHaveTextContent('All workspaces');
  });

  it('an unknown project id shows the server’s "not found" as a clear message', async () => {
    api.tasks.mockRejectedValue(new ApiError(404, 'Not found'));
    api.sprints.mockRejectedValue(new ApiError(404, 'Not found'));
    api.workflows.mockRejectedValue(new ApiError(404, 'Not found'));
    show('?project=0190d0a0-0000-7000-8000-0000000000ff');
    const alerts = await screen.findAllByRole('alert');
    expect(alerts[0]).toHaveTextContent(/workspace or project was not found/i);
  });
});
