import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  BurndownPoint,
  OrganizationRole,
  OrganizationSummary,
  SprintDto,
  TaskSummaryDto,
  WorkspaceDto,
} from '@worksync/shared';
import { MemoryRouter } from 'react-router-dom';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOrgContext, OrgContext } from '@/features/organizations/org-context';
import { orgKeys } from '@/features/organizations/use-organizations';
import { BurndownChart } from './burndown-chart';
import { CompleteSprintDialog } from './complete-sprint-dialog';
import { SprintBoard } from './sprint-board';
import { SprintsPage } from './sprints-page';
import { sprintsApi } from './sprints-api';
import { sk } from './use-sprints';

vi.mock('./sprints-api', () => ({
  sprintsApi: { complete: vi.fn().mockResolvedValue({}) },
}));

beforeAll(() => {
  // Radix Select needs a few browser features that jsdom lacks.
  Element.prototype.scrollIntoView = () => undefined;
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => undefined;
});
beforeEach(() => vi.clearAllMocks());

const iso = new Date().toISOString();
const workspace: WorkspaceDto = {
  id: 'w1',
  name: 'Platform',
  slug: 'platform',
  description: null,
  createdAt: iso,
};
const sprint = (over: Partial<SprintDto>): SprintDto => ({
  id: 's1',
  workspaceId: 'w1',
  name: 'Sprint 1',
  goal: null,
  startDate: '2026-12-07',
  endDate: '2026-12-20',
  status: 'PLANNED',
  startedAt: null,
  completedAt: null,
  createdBy: { id: 'u', name: 'Pat', email: 'p@x.io', avatarUrl: null },
  createdAt: iso,
  taskCount: 0,
  completedCount: 0,
  progress: null,
  ...over,
});

function setup(role: OrganizationRole, seed: (qc: QueryClient) => void, ui: React.ReactNode) {
  const org: OrganizationSummary = {
    id: 'org-1',
    name: 'Acme',
    slug: 'acme',
    role,
    createdAt: iso,
  };
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(orgKeys.workspaces(org.id), [workspace]);
  seed(qc);
  return render(
    <QueryClientProvider client={qc}>
      <OrgContext.Provider value={buildOrgContext(org)}>
        <MemoryRouter>{ui}</MemoryRouter>
      </OrgContext.Provider>
    </QueryClientProvider>,
  );
}

describe('Sprints page', () => {
  const seed = (qc: QueryClient) => {
    qc.setQueryData(sk.list('org-1', { workspaceId: 'w1' }), [
      sprint({
        id: 'a',
        name: 'Running',
        status: 'ACTIVE',
        taskCount: 4,
        completedCount: 1,
        progress: 25,
      }),
      sprint({ id: 'p', name: 'Next up' }),
      sprint({ id: 'c', name: 'Old one', status: 'COMPLETED' }),
    ]);
    qc.setQueryData(sk.velocity('org-1', 'w1'), []);
  };

  it('groups sprints and lets a Project Manager create one', () => {
    setup('PROJECT_MANAGER', seed, <SprintsPage />);
    expect(screen.getByRole('region', { name: 'Active' })).toHaveTextContent('Running');
    expect(screen.getByRole('region', { name: 'Planned' })).toHaveTextContent('Next up');
    expect(screen.getByRole('region', { name: 'Completed' })).toHaveTextContent('Old one');
    expect(screen.getByRole('region', { name: 'Active' })).toHaveTextContent('1 of 4 done');
    expect(screen.getByRole('button', { name: /new sprint/i })).toBeEnabled();
  });

  it.each<OrganizationRole>(['DEVELOPER', 'MEMBER', 'VIEWER'])(
    'hides planning actions from a %s',
    (role) => {
      setup(role, seed, <SprintsPage />);
      expect(screen.getByText('Running')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /new sprint/i })).not.toBeInTheDocument();
    },
  );

  it('explains an empty workspace differently to people who cannot plan', () => {
    const empty = (qc: QueryClient) => qc.setQueryData(sk.list('org-1', { workspaceId: 'w1' }), []);
    const { unmount } = setup('VIEWER', empty, <SprintsPage />);
    expect(screen.getByText(/ask an owner, admin or project manager/i)).toBeInTheDocument();
    unmount();
    setup('ADMIN', empty, <SprintsPage />);
    expect(screen.getAllByRole('button', { name: /new sprint/i }).length).toBeGreaterThan(0);
  });
});

describe('BurndownChart', () => {
  const points: BurndownPoint[] = [
    { date: '2026-12-07', remaining: 8, ideal: 8, scope: 8 },
    { date: '2026-12-08', remaining: 5, ideal: 4, scope: 8 },
    { date: '2026-12-09', remaining: null, ideal: 0, scope: null },
  ];
  it('describes the latest known day for screen readers and offers a data table', () => {
    render(<BurndownChart points={points} unit="points" />);
    expect(screen.getByRole('img')).toHaveAccessibleName(
      /5 points remained of 8; an even pace would be 4/,
    );
    expect(screen.getByRole('table', { name: /burndown data/i })).toBeInTheDocument();
    expect(screen.getAllByText('not yet', { selector: 'td' })).toHaveLength(2);
  });
  it('shows a hint before the sprint starts', () => {
    render(<BurndownChart points={[]} unit="tasks" />);
    expect(screen.getByText(/appears once the sprint has started/i)).toBeInTheDocument();
  });
});

describe('Complete sprint dialog', () => {
  const current = sprint({ id: 'now', status: 'ACTIVE' });
  const seed = (qc: QueryClient) =>
    qc.setQueryData(sk.list('org-1', { workspaceId: 'w1', status: 'PLANNED' }), [
      sprint({ id: 'next', name: 'Next sprint' }),
      sprint({ id: 'other-ws', name: 'Elsewhere', workspaceId: 'w2' }),
    ]);

  it('sends unfinished work to the backlog by default', async () => {
    setup(
      'PROJECT_MANAGER',
      seed,
      <CompleteSprintDialog
        open
        onOpenChange={() => undefined}
        orgId="org-1"
        sprint={current}
        unfinished={3}
        onDone={() => undefined}
      />,
    );
    expect(screen.getByText(/3 unfinished tasks keep their status/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /complete sprint/i }));
    await waitFor(() => expect(sprintsApi.complete).toHaveBeenCalledWith('org-1', 'now', null));
  });

  it('can carry the work into a planned sprint of the same workspace only', async () => {
    setup(
      'PROJECT_MANAGER',
      seed,
      <CompleteSprintDialog
        open
        onOpenChange={() => undefined}
        orgId="org-1"
        sprint={current}
        unfinished={2}
        onDone={() => undefined}
      />,
    );
    await userEvent.click(screen.getByRole('combobox', { name: /unfinished work goes to/i }));
    expect(screen.queryByRole('option', { name: /elsewhere/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('option', { name: /next sprint/i }));
    await userEvent.click(screen.getByRole('button', { name: /complete sprint/i }));
    await waitFor(() => expect(sprintsApi.complete).toHaveBeenCalledWith('org-1', 'now', 'next'));
  });

  it('does not ask where work goes when everything is finished', () => {
    setup(
      'PROJECT_MANAGER',
      seed,
      <CompleteSprintDialog
        open
        onOpenChange={() => undefined}
        orgId="org-1"
        sprint={current}
        unfinished={0}
        onDone={() => undefined}
      />,
    );
    expect(screen.getByText(/all tasks are finished/i)).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });
});

describe('Sprint board', () => {
  const task = (
    id: string,
    key: string,
    number: number,
    priority: TaskSummaryDto['priority'],
    status: TaskSummaryDto['status'],
  ) =>
    ({
      id,
      key,
      number,
      projectKey: key.split('-')[0],
      projectName: key.split('-')[0] === 'WEB' ? 'Website' : 'API',
      title: `Task ${key}`,
      priority,
      status,
      estimate: number,
      assignees: [],
      labels: [],
    }) as unknown as TaskSummaryDto;
  const seed = (qc: QueryClient) =>
    qc.setQueryData(['orgs', 'org-1', 'tasks', 'all', { sprintId: 's1', limit: 200 }], {
      items: [
        task('1', 'API-4', 4, 'LOW', 'TODO'),
        task('2', 'WEB-1', 1, 'CRITICAL', 'TODO'),
        task('3', 'API-5', 5, 'LOW', 'COMPLETED'),
      ],
      total: 3,
      page: 1,
      limit: 200,
    });

  it('shows tasks of several projects in status columns, most urgent first', () => {
    setup(
      'DEVELOPER',
      seed,
      <SprintBoard orgId="org-1" sprintId="s1" canWrite onOpen={() => undefined} />,
    );
    const todo = screen.getByRole('region', { name: 'To Do column' });
    const keys = within(todo)
      .getAllByRole('button')
      .map((b) => b.getAttribute('aria-label')!.split(':')[0]);
    expect(keys).toEqual(['WEB-1', 'API-4']); // priority first, even from another project
    expect(screen.getByRole('region', { name: 'Completed column' })).toHaveTextContent('API-5');
    expect(screen.getAllByRole('region')).toHaveLength(6);
  });

  it('is read-only for viewers', () => {
    setup(
      'VIEWER',
      seed,
      <SprintBoard orgId="org-1" sprintId="s1" canWrite={false} onOpen={() => undefined} />,
    );
    expect(screen.getByText(/read-only for you/i)).toBeInTheDocument();
  });
});
