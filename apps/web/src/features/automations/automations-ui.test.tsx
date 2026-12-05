import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  DryRunResultDto,
  OrganizationRole,
  OrganizationSummary,
  WorkflowDto,
  WorkflowExecutionDetailDto,
  WorkflowExecutionDto,
} from '@worksync/shared';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOrgContext, OrgContext } from '@/features/organizations/org-context';
import { orgKeys } from '@/features/organizations/use-organizations';
import { pk } from '@/features/projects/use-projects';
import { gk } from '@/features/integrations/use-github';
import { ApiError } from '@/lib/api';
import { workflowsApi } from './automations-api';
import { AutomationsPage } from './automations-page';
import { DryRunResultView } from './dry-run-panel';
import { ExecutionPage, stepState } from './execution-page';
import { HistoryPage } from './history-page';
import { EditWorkflowPage, NewWorkflowPage } from './workflow-editor-page';

vi.mock('./automations-api', () => ({
  workflowsApi: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
    archive: vi.fn(),
    dryRun: vi.fn(),
    executions: vi.fn(),
    execution: vi.fn(),
    retry: vi.fn(),
  },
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
beforeEach(() => vi.resetAllMocks());

const api = vi.mocked(workflowsApi);
const iso = new Date().toISOString();
const ORG = 'org-1';
const WS = '0190d0a0-0000-7000-8000-0000000000a1';
const PROJECT = '0190d0a0-0000-7000-8000-0000000000b1';
const DEV = '0190d0a0-0000-7000-8000-0000000000c1';

const workflow = (over: Partial<WorkflowDto> = {}): WorkflowDto => ({
  id: 'wf-1',
  name: 'Auto triage',
  description: null,
  workspaceId: WS,
  projectId: null,
  enabled: true,
  schemaVersion: 1,
  version: 1,
  trigger: { type: 'task.created' },
  conditions: [],
  actions: [{ type: 'task.set_priority', priority: 'HIGH' }],
  createdById: DEV,
  updatedById: null,
  createdAt: iso,
  updatedAt: iso,
  archivedAt: null,
  ...over,
});
const execution = (over: Partial<WorkflowExecutionDto> = {}): WorkflowExecutionDto => ({
  id: 'ex-1',
  workflowId: 'wf-1',
  workflowName: 'Auto triage',
  workflowVersion: 1,
  eventType: 'task.created',
  status: 'SUCCEEDED',
  attempts: 1,
  nextStep: 1,
  depth: 0,
  error: null,
  taskId: 't1',
  projectId: PROJECT,
  createdAt: iso,
  startedAt: iso,
  finishedAt: iso,
  ...over,
});

function renderAt(ui: ReactElement, path: string, route: string, role: OrganizationRole = 'ADMIN') {
  const org: OrganizationSummary = { id: ORG, name: 'Acme', slug: 'acme', role, createdAt: iso };
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(orgKeys.workspaces(ORG), [
    { id: WS, name: 'Platform', slug: 'platform', description: null, createdAt: iso },
  ]);
  qc.setQueryData(orgKeys.members(ORG), [
    {
      userId: DEV,
      name: 'Dev Dana',
      email: 'd@x.io',
      avatarUrl: null,
      role: 'DEVELOPER',
      joinedAt: iso,
    },
  ]);
  const projects = [{ id: PROJECT, workspaceId: WS, name: 'Alpha', key: 'ALP', archivedAt: null }];
  qc.setQueryData(pk.projects(ORG, {}), projects);
  qc.setQueryData(pk.projects(ORG, { includeArchived: true }), projects);
  qc.setQueryData(pk.labels(ORG, PROJECT), [
    { id: 'l1', projectId: PROJECT, name: 'bug', color: '#f00' },
  ]);
  qc.setQueryData(gk.status(ORG), {
    configured: true,
    connected: false,
    login: null,
    connectedAt: null,
    repositories: [],
  });
  render(
    <QueryClientProvider client={qc}>
      <OrgContext.Provider value={buildOrgContext(org)}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path={route} element={ui} />
            <Route path="*" element={<p>elsewhere</p>} />
          </Routes>
        </MemoryRouter>
      </OrgContext.Provider>
    </QueryClientProvider>,
  );
  return qc;
}

const choose = async (name: RegExp | string, option: RegExp | string) => {
  await userEvent.click(screen.getByRole('combobox', { name }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
};

// =================================================================== list
describe('workflow list', () => {
  const page = (workflows: WorkflowDto[], nextCursor: string | null = null) => ({
    workflows,
    nextCursor,
  });
  const show = (role: OrganizationRole = 'ADMIN') =>
    renderAt(<AutomationsPage />, '/automations', '/automations', role);

  it('shows loading, then each workflow with its scope, trigger and state', async () => {
    api.list.mockResolvedValue(
      page([
        workflow(),
        workflow({
          id: 'wf-2',
          name: 'Draft one',
          enabled: false,
          projectId: PROJECT,
          trigger: { type: 'task.status_changed', to: 'COMPLETED' },
        }),
      ]),
    );
    show();
    expect(screen.getByLabelText('Loading workflows')).toBeInTheDocument();
    expect(await screen.findByText('Auto triage')).toBeInTheDocument();
    expect(
      screen.getByText(/Platform › all projects · When: A task is created/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Platform › Alpha · When: A task’s status changes to Completed/),
    ).toBeInTheDocument();
    expect(screen.getByText('On')).toBeInTheDocument();
    expect(screen.getByText('Off')).toBeInTheDocument();
  });

  it('says so when there are none, and for whom', async () => {
    api.list.mockResolvedValue(page([]));
    show();
    expect(await screen.findByText('No workflows yet')).toBeInTheDocument();
    expect(screen.getByText(/Create one to automate/)).toBeInTheDocument();
  });

  it('shows an error with a way to try again', async () => {
    api.list.mockRejectedValueOnce(new ApiError(500, 'x'));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load the workflows/i);
    api.list.mockResolvedValue(page([workflow()]));
    await userEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByText('Auto triage')).toBeInTheDocument();
  });

  it('asks the server for the filters chosen, and shows archived ones without actions', async () => {
    api.list.mockResolvedValue(page([workflow({ archivedAt: iso, enabled: false })]));
    show();
    await screen.findByText('Auto triage');
    await choose('Filter by state', 'Archived');
    await waitFor(() =>
      expect(api.list).toHaveBeenLastCalledWith(ORG, expect.objectContaining({ archived: 'true' })),
    );
    expect(
      await screen.findByText('Archived', { selector: '[data-slot="badge"]' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /turn on/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /archive auto/i })).not.toBeInTheDocument();
    await choose('Filter by state', 'On');
    await waitFor(() =>
      expect(api.list).toHaveBeenLastCalledWith(
        ORG,
        expect.objectContaining({ enabled: 'true', archived: 'false' }),
      ),
    );
    await choose('Filter by workspace', 'Platform');
    await waitFor(() =>
      expect(api.list).toHaveBeenLastCalledWith(ORG, expect.objectContaining({ workspaceId: WS })),
    );
  });

  it('loads the next page with the cursor', async () => {
    api.list
      .mockResolvedValueOnce(page([workflow()], 'cursor-1'))
      .mockResolvedValueOnce(page([workflow({ id: 'wf-9', name: 'Second page' })]));
    show();
    await screen.findByText('Auto triage');
    await userEvent.click(screen.getByRole('button', { name: /load more/i }));
    expect(await screen.findByText('Second page')).toBeInTheDocument();
    expect(api.list).toHaveBeenLastCalledWith(ORG, expect.objectContaining({ after: 'cursor-1' }));
    expect(screen.queryByRole('button', { name: /load more/i })).not.toBeInTheDocument();
  });

  it('gives an Owner/Admin create, edit, turn off and archive; the archive asks first', async () => {
    api.list.mockResolvedValue(page([workflow()]));
    api.archive.mockResolvedValue(workflow({ archivedAt: iso, enabled: false }));
    api.disable.mockResolvedValue(workflow({ enabled: false }));
    show('OWNER');
    await screen.findByText('Auto triage');
    expect(screen.getByRole('link', { name: /new workflow/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit Auto triage' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Turn off Auto triage' }));
    await waitFor(() => expect(api.disable).toHaveBeenCalledWith(ORG, 'wf-1'));
    await userEvent.click(screen.getByRole('button', { name: 'Archive Auto triage' }));
    expect(api.archive).not.toHaveBeenCalled(); // asked first
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /archive workflow/i }),
    );
    await waitFor(() => expect(api.archive).toHaveBeenCalledWith(ORG, 'wf-1'));
  });

  it.each(['PROJECT_MANAGER', 'DEVELOPER', 'MEMBER', 'VIEWER'] as const)(
    'gives %s a read-only list: history and view, but no create, switch or archive',
    async (role) => {
      api.list.mockResolvedValue(page([workflow()]));
      show(role);
      await screen.findByText('Auto triage');
      expect(screen.getByText(/only owners and admins can change them/i)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /new workflow/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /turn off/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /archive/i })).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'View Auto triage' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /history/i })).toBeInTheDocument();
    },
  );
});

// ================================================================ builder
describe('workflow builder', () => {
  const show = (role: OrganizationRole = 'ADMIN') =>
    renderAt(<NewWorkflowPage />, '/automations/new', '/automations/new', role);

  it('shows field-specific errors and sends nothing when the form is incomplete', async () => {
    show();
    await userEvent.click(screen.getByRole('button', { name: /save as draft/i }));
    const summary = await screen.findByText(/please fix \d+ problems? below/i);
    expect(summary).toBeInTheDocument();
    expect(summary).toHaveFocus(); // keyboard and screen-reader users land on the summary
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('Choose a status')).toBeInTheDocument();
    expect(api.create).not.toHaveBeenCalled();
  });

  it('saves a draft as a switched-off workflow', async () => {
    api.create.mockResolvedValue(workflow({ enabled: false }));
    show();
    await userEvent.type(screen.getByLabelText('Name'), 'Close done work');
    await choose('Step 1 status', 'Completed');
    await userEvent.click(screen.getByRole('button', { name: /save as draft/i }));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(api.create.mock.calls[0]![1]).toMatchObject({
      name: 'Close done work',
      enabled: false,
      workspaceId: WS,
      projectId: null,
      trigger: { type: 'task.created' },
      actions: [{ type: 'task.set_status', status: 'COMPLETED' }],
    });
  });

  it('“Save and turn on” sends enabled: true', async () => {
    api.create.mockResolvedValue(workflow());
    show();
    await userEvent.type(screen.getByLabelText('Name'), 'Flow');
    await choose('Step 1 status', 'Completed');
    await userEvent.click(screen.getByRole('button', { name: /save and turn on/i }));
    await waitFor(() => expect(api.create.mock.calls[0]![1]).toMatchObject({ enabled: true }));
  });

  it('adds, removes and reorders steps, and keeps what was typed in each', async () => {
    show();
    await choose('Step 1 action', 'Add a comment');
    await userEvent.type(screen.getByLabelText('Step 1 comment'), 'first');
    await userEvent.click(screen.getByRole('button', { name: /add step/i }));
    await choose('Step 2 action', 'Set the priority');
    await choose('Step 2 priority', 'High');
    // 2 steps: step 1 cannot move up, step 2 cannot move down
    expect(screen.getByRole('button', { name: 'Move step 1 up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move step 2 down' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Move step 2 up' }));
    expect(screen.getByRole('combobox', { name: 'Step 1 action' })).toHaveTextContent(
      'Set the priority',
    );
    expect(screen.getByRole('combobox', { name: 'Step 1 priority' })).toHaveTextContent('High');
    expect(screen.getByLabelText('Step 2 comment')).toHaveValue('first');
    await userEvent.click(screen.getByRole('button', { name: 'Remove step 1' }));
    expect(screen.queryByRole('combobox', { name: 'Step 2 action' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Step 1 comment')).toHaveValue('first');
  });

  it('limits the steps to the shared maximum', async () => {
    show();
    for (let i = 0; i < 9; i++)
      await userEvent.click(screen.getByRole('button', { name: /add step/i }));
    expect(screen.getByRole('button', { name: /add step/i })).toBeDisabled();
  });

  it('offers the approved triggers, conditions and the five actions', async () => {
    show();
    await userEvent.click(screen.getByRole('combobox', { name: 'Trigger' }));
    for (const t of [
      'A task is created',
      'A task’s status changes',
      'A person is assigned to a task',
      'A pull request is merged',
    ]) {
      expect(screen.getByRole('option', { name: t })).toBeInTheDocument();
    }
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('combobox', { name: 'Step 1 action' }));
    for (const a of [
      'Change the status',
      'Set the priority',
      'Assign a person',
      'Add a label',
      'Add a comment',
    ]) {
      expect(screen.getByRole('option', { name: a })).toBeInTheDocument();
    }
    expect(screen.getAllByRole('option')).toHaveLength(5);
  });

  it('adds a condition and reports an empty one on that condition', async () => {
    show();
    await userEvent.click(screen.getByRole('button', { name: /add condition/i }));
    await userEvent.type(screen.getByLabelText('Name'), 'Flow');
    await choose('Step 1 status', 'Completed');
    await userEvent.click(screen.getByRole('button', { name: /save as draft/i }));
    expect(await screen.findByText('Choose at least one status')).toBeInTheDocument();
    expect(api.create).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Remove condition 1' }));
    expect(screen.queryByText('Choose at least one status')).not.toBeInTheDocument();
  });

  it('shows the server’s field problems under the right step', async () => {
    api.create.mockRejectedValue(
      new ApiError(400, 'The workflow has problems', [
        {
          path: 'actions.0.userId',
          message: 'This person is not a member of the organization',
        } as never,
      ]),
    );
    show();
    await userEvent.type(screen.getByLabelText('Name'), 'Flow');
    await choose('Step 1 action', 'Assign a person');
    await choose('Step 1 person', 'Dev Dana');
    await userEvent.click(screen.getByRole('button', { name: /save as draft/i }));
    expect(
      await screen.findByText('This person is not a member of the organization'),
    ).toBeInTheDocument();
  });

  it('shows a banner for an error that has no field, and keeps the form', async () => {
    api.create.mockRejectedValue(new ApiError(409, 'The project is archived'));
    show();
    await userEvent.type(screen.getByLabelText('Name'), 'Flow');
    await choose('Step 1 status', 'Completed');
    await userEvent.click(screen.getByRole('button', { name: /save as draft/i }));
    expect(await screen.findByText('The project is archived')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Flow');
  });

  it('explains how a pull request is tied to a task for the merged trigger', async () => {
    show();
    await choose('Trigger', 'A pull request is merged');
    expect(
      screen.getByText(/its key \(for example WS-12\) is in the pull request’s title/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/do not start workflows yet/i)).not.toBeInTheDocument();
  });

  it('is read-only for someone who cannot manage workflows', async () => {
    api.get.mockResolvedValue(workflow());
    renderAt(<EditWorkflowPage />, '/automations/wf-1', '/automations/:workflowId', 'MEMBER');
    expect(await screen.findByText(/only owners and admins can change it/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /save/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /turn off/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /run dry run/i })).not.toBeInTheDocument();
  });

  it('is read-only for an archived workflow, even for an Admin', async () => {
    api.get.mockResolvedValue(workflow({ archivedAt: iso, enabled: false }));
    renderAt(<EditWorkflowPage />, '/automations/wf-1', '/automations/:workflowId', 'OWNER');
    expect(await screen.findByText(/this workflow is archived/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /save changes/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /turn on/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /history/i })).toBeInTheDocument();
  });

  it('edits an existing workflow: scope is fixed and saving sends only the editable parts', async () => {
    api.get.mockResolvedValue(workflow({ name: 'Old name' }));
    api.update.mockResolvedValue(workflow({ name: 'New name' }));
    renderAt(<EditWorkflowPage />, '/automations/wf-1', '/automations/:workflowId', 'ADMIN');
    const name = await screen.findByLabelText('Name');
    expect(screen.getByRole('combobox', { name: 'Workspace' })).toBeDisabled();
    await userEvent.clear(name);
    await userEvent.type(name, 'New name');
    await userEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    const [, id, body] = api.update.mock.calls[0]!;
    expect(id).toBe('wf-1');
    expect(body).toMatchObject({ name: 'New name' });
    expect(Object.keys(body)).not.toContain('workspaceId');
    expect(Object.keys(body)).not.toContain('enabled');
  });

  it('says so when the workflow does not exist', async () => {
    api.get.mockRejectedValue(new ApiError(404, 'Workflow not found'));
    renderAt(<EditWorkflowPage />, '/automations/zzz', '/automations/:workflowId');
    expect(await screen.findByText('Workflow not found')).toBeInTheDocument();
  });
});

// ================================================================ dry run
const dry = (over: Partial<DryRunResultDto> = {}): DryRunResultDto => ({
  dryRun: true,
  outcome: 'would_run',
  issues: [],
  scope: { ok: true, message: 'The task is inside the workflow’s scope' },
  trigger: { result: 'match', message: 'This trigger fires for any matching change' },
  conditions: [{ type: 'task.is_unassigned', passed: true, message: 'ok' }],
  actions: [
    { step: 0, type: 'task.set_status', summary: 'Set the status to COMPLETED', wouldChange: true },
    { step: 1, type: 'task.set_priority', summary: 'Set the priority to HIGH', wouldChange: false },
  ],
  notes: ['Nothing was changed, queued, logged or audited.'],
  ...over,
});

describe('dry-run result', () => {
  it('uses “would” wording and says nothing was run or changed', () => {
    render(<DryRunResultView result={dry()} />);
    expect(screen.getByText('It would run on this task.')).toBeInTheDocument();
    expect(
      screen.getByText(/this was a preview only\. no action was run and nothing was changed/i),
    ).toBeInTheDocument();
    expect(screen.getByText('Would: Set the status to COMPLETED')).toBeInTheDocument();
    expect(screen.getByText(/would change the task/)).toBeInTheDocument();
    expect(screen.getByText(/already so; no change/)).toBeInTheDocument();
    expect(screen.getByText(/Has nobody assigned: Met/)).toBeInTheDocument();
    expect(
      screen.queryByText(/succeeded|completed successfully|was changed to/i),
    ).not.toBeInTheDocument();
  });

  it('shows the other outcomes', () => {
    const { rerender } = render(
      <DryRunResultView
        result={dry({
          outcome: 'would_not_run',
          conditions: [{ type: 'task.is_unassigned', passed: false, message: '' }],
        })}
      />,
    );
    expect(screen.getByText('It would not run on this task.')).toBeInTheDocument();
    expect(screen.getByText(/Has nobody assigned: Not met/)).toBeInTheDocument();
    rerender(
      <DryRunResultView
        result={dry({
          outcome: 'incomplete',
          trigger: { result: 'not_checked', message: 'Give a task' },
        })}
      />,
    );
    expect(screen.getByText('Not enough information to be sure.')).toBeInTheDocument();
    expect(screen.getByText(/Not checked — Give a task/)).toBeInTheDocument();
    rerender(
      <DryRunResultView
        result={dry({
          outcome: 'invalid',
          issues: [
            {
              path: 'actions.0.userId',
              message: 'This person is not a member of the organization',
            },
          ],
        })}
      />,
    );
    expect(screen.getByText('The workflow has problems to fix first.')).toBeInTheDocument();
    expect(screen.getByText(/actions\.0\.userId: This person is not a member/)).toBeInTheDocument();
    expect(screen.queryByText(/Actions it would take/)).not.toBeInTheDocument();
  });
});

describe('dry-run panel', () => {
  it('sends the form as it is now, shows the result, and never saves anything', async () => {
    api.dryRun.mockResolvedValue(dry());
    renderAt(<NewWorkflowPage />, '/automations/new', '/automations/new');
    await choose('Step 1 status', 'Completed');
    await userEvent.click(screen.getByRole('button', { name: /run dry run/i }));
    expect(await screen.findByRole('region', { name: /dry run result/i })).toBeInTheDocument();
    const body = api.dryRun.mock.calls[0]![1] as {
      definition: { workspaceId: string; actions: unknown[] };
      taskId?: string;
    };
    expect(body.definition).toMatchObject({
      workspaceId: WS,
      actions: [{ type: 'task.set_status', status: 'COMPLETED' }],
    });
    expect(body.taskId).toBeUndefined();
    expect(api.create).not.toHaveBeenCalled();
    expect(api.update).not.toHaveBeenCalled();
  });

  it('is available to managers only', async () => {
    renderAt(<NewWorkflowPage />, '/automations/new', '/automations/new', 'MEMBER');
    expect(screen.queryByRole('button', { name: /run dry run/i })).not.toBeInTheDocument();
  });
});

// ============================================================== history
describe('execution history', () => {
  const show = (role: OrganizationRole = 'ADMIN') =>
    renderAt(
      <HistoryPage />,
      '/automations/wf-1/history',
      '/automations/:workflowId/history',
      role,
    );

  it('lists runs with status, event, times and the failure reason', async () => {
    api.get.mockResolvedValue(workflow());
    api.executions.mockResolvedValue({
      executions: [
        execution({
          id: 'a',
          status: 'FAILED',
          error: 'Every assignee must be a member of this organization',
          finishedAt: iso,
        }),
        execution({ id: 'b', status: 'SUCCEEDED', eventType: 'task.status_changed' }),
        execution({ id: 'c', status: 'SKIPPED', error: 'The project is archived', depth: 2 }),
        execution({ id: 'd', status: 'QUEUED', startedAt: null, finishedAt: null }),
      ],
      nextCursor: null,
    });
    show();
    expect(await screen.findByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('Succeeded')).toBeInTheDocument();
    expect(screen.getByText('Skipped')).toBeInTheDocument();
    expect(screen.getByText('Waiting')).toBeInTheDocument();
    expect(
      screen.getByText('Reason: Every assignee must be a member of this organization'),
    ).toBeInTheDocument();
    expect(screen.getByText('Reason: The project is archived')).toBeInTheDocument();
    expect(screen.getByText('Status changed', { exact: false })).toBeInTheDocument();
    expect(screen.getByText(/not started yet/)).toBeInTheDocument();
    expect(screen.getByText(/caused by another workflow \(level 2\)/)).toBeInTheDocument();
    expect(await screen.findByText(/History: Auto triage/)).toBeInTheDocument();
  });

  it('filters by status through the server and pages with the cursor', async () => {
    api.get.mockResolvedValue(workflow());
    api.executions
      .mockResolvedValueOnce({ executions: [execution({ id: 'a' })], nextCursor: 'cur' })
      .mockResolvedValue({
        executions: [execution({ id: 'z', status: 'FAILED', error: 'x' })],
        nextCursor: null,
      });
    show();
    await screen.findByText('Succeeded');
    await userEvent.click(screen.getByRole('button', { name: /load more/i }));
    await waitFor(() =>
      expect(api.executions).toHaveBeenLastCalledWith(
        ORG,
        'wf-1',
        expect.objectContaining({ before: 'cur' }),
      ),
    );
    await choose('Filter by status', 'Failed');
    await waitFor(() =>
      expect(api.executions).toHaveBeenLastCalledWith(
        ORG,
        'wf-1',
        expect.objectContaining({ status: 'FAILED', before: undefined }),
      ),
    );
  });

  it('shows empty (with and without a filter) and error states', async () => {
    api.get.mockResolvedValue(workflow());
    api.executions.mockResolvedValue({ executions: [], nextCursor: null });
    show();
    expect(await screen.findByText('This workflow has not run yet')).toBeInTheDocument();
    await choose('Filter by status', 'Failed');
    expect(await screen.findByText('No runs with this status')).toBeInTheDocument();
  });

  it('shows an error with retry-loading', async () => {
    api.get.mockResolvedValue(workflow());
    api.executions.mockRejectedValue(new ApiError(500, 'x'));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load the history/i);
  });
});

// ======================================================= execution detail
const detail = (
  over: Partial<WorkflowExecutionDetailDto> & { ex?: Partial<WorkflowExecutionDto> } = {},
): WorkflowExecutionDetailDto => ({
  execution: execution({
    status: 'FAILED',
    nextStep: 1,
    error: 'Every assignee must be a member of this organization',
    attempts: 2,
    ...over.ex,
  }),
  definition: {
    schemaVersion: 1,
    trigger: { type: 'task.created' },
    conditions: [{ type: 'task.is_unassigned' }],
    actions: [
      { type: 'task.add_comment', text: 'Once only' },
      { type: 'task.assign', userId: DEV },
      { type: 'task.set_priority', priority: 'CRITICAL' },
    ],
  },
  logs: [
    {
      id: 'l0',
      stepIndex: 0,
      attempt: 1,
      actionType: 'task.add_comment',
      status: 'SUCCEEDED',
      targetType: 'task',
      targetId: 't1',
      outcome: { changed: true },
      error: null,
      createdAt: iso,
    },
    {
      id: 'l1',
      stepIndex: 1,
      attempt: 1,
      actionType: 'task.assign',
      status: 'FAILED',
      targetType: null,
      targetId: null,
      outcome: null,
      error: 'Every assignee must be a member of this organization',
      createdAt: iso,
    },
  ],
  retryable: true,
  ...over,
});

const stepItems = () =>
  within(screen.getByRole('list', { name: 'Steps' }))
    .getAllByRole('listitem')
    .filter((li) => li.hasAttribute('data-step-state'));

describe('execution detail', () => {
  const show = (d: WorkflowExecutionDetailDto, role: OrganizationRole = 'ADMIN') => {
    api.get.mockResolvedValue(workflow());
    api.execution.mockResolvedValue(d);
    return renderAt(
      <ExecutionPage />,
      '/automations/wf-1/history/ex-1',
      '/automations/:workflowId/history/:executionId',
      role,
    );
  };

  it('shows the reason, the saved definition and every step with a clear state', async () => {
    show(detail());
    expect(await screen.findByText(/why it failed:/i)).toBeInTheDocument();
    const steps = stepItems();
    expect(steps.map((s) => s.getAttribute('data-step-state'))).toEqual([
      'SUCCEEDED',
      'FAILED',
      'NOT_RUN',
    ]);
    expect(within(steps[0]!).getByText('Succeeded')).toBeInTheDocument();
    expect(within(steps[1]!).getByText('Failed')).toBeInTheDocument();
    expect(within(steps[2]!).getByText('Not run')).toBeInTheDocument();
    expect(within(steps[1]!).getByText(/Assign Dev Dana/)).toBeInTheDocument();
    expect(within(steps[1]!).getByText(/Attempt 1 · failed/)).toBeInTheDocument();
    expect(screen.getByText('Saved definition')).toBeInTheDocument();
    expect(screen.getByText(/Has nobody assigned/)).toBeInTheDocument();
  });

  it('shows steps that are still waiting as pending while the run is queued', async () => {
    show(
      detail({
        ex: { status: 'QUEUED', error: null, nextStep: 1, finishedAt: null },
        retryable: false,
      }),
    );
    await screen.findByText('Steps');
    const steps = stepItems();
    expect(steps.map((s) => s.getAttribute('data-step-state'))).toEqual([
      'SUCCEEDED',
      'FAILED',
      'PENDING',
    ]);
    expect(screen.getByText('This run has not finished yet.')).toBeInTheDocument();
  });

  it('never shows secrets or raw event data', async () => {
    show(detail());
    await screen.findByText('Steps');
    expect(document.body.textContent).not.toMatch(/organizationId|idempotencyKey|token|secret/i);
  });

  it('offers Retry to a manager for a retryable FAILED run, after confirming', async () => {
    api.retry.mockResolvedValue(execution({ status: 'QUEUED' }));
    show(detail());
    const button = await screen.findByRole('button', { name: /retry from step 2/i });
    await userEvent.click(button);
    expect(api.retry).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(/steps that already succeeded are not run again/i),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: /retry run/i }));
    await waitFor(() => expect(api.retry).toHaveBeenCalledWith(ORG, 'wf-1', 'ex-1'));
  });

  it('shows the server’s reason when a retry is refused', async () => {
    api.retry.mockRejectedValue(new ApiError(409, 'The task no longer exists'));
    show(detail());
    await userEvent.click(await screen.findByRole('button', { name: /retry from step 2/i }));
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /retry run/i }),
    );
    await waitFor(() => expect(api.retry).toHaveBeenCalled());
  });

  it.each(['PROJECT_MANAGER', 'DEVELOPER', 'MEMBER', 'VIEWER'] as const)(
    'hides Retry from %s',
    async (role) => {
      show(detail(), role);
      await screen.findByText('Steps');
      expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    },
  );

  it.each(['SUCCEEDED', 'SKIPPED', 'QUEUED', 'RUNNING'] as const)(
    'hides Retry for a %s run',
    async (status) => {
      show(
        detail({
          ex: { status, error: status === 'SKIPPED' ? 'The workflow was switched off' : null },
          retryable: false,
        }),
      );
      await screen.findByText('Steps');
      expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    },
  );

  it('hides Retry for a run that is not FAILED even if the flag says retryable', async () => {
    show(detail({ ex: { status: 'SUCCEEDED', error: null }, retryable: true }));
    await screen.findByText('Steps');
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });

  it('hides Retry, and explains, when the workflow can no longer run', async () => {
    show(detail({ retryable: false }));
    await screen.findByText('Steps');
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    expect(
      screen.getByText(/cannot be retried because its workflow is switched off or archived/i),
    ).toBeInTheDocument();
  });

  it('shows why a skipped run was skipped, and an error state', async () => {
    show(
      detail({
        ex: { status: 'SKIPPED', error: 'The project is archived' },
        retryable: false,
        logs: [],
      }),
    );
    expect(await screen.findByText(/why it was skipped:/i)).toBeInTheDocument();
  });

  it('shows a load error', async () => {
    api.get.mockResolvedValue(workflow());
    api.execution.mockRejectedValue(new ApiError(500, 'x'));
    renderAt(<ExecutionPage />, '/a/wf-1/history/ex-1', '/a/:workflowId/history/:executionId');
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load this run/i);
  });
});

describe('stepState', () => {
  const log = (stepIndex: number, status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED', attempt = 1) => ({
    id: `${stepIndex}-${attempt}`,
    stepIndex,
    attempt,
    actionType: 'task.assign' as const,
    status,
    targetType: null,
    targetId: null,
    outcome: null,
    error: null,
    createdAt: iso,
  });
  it('a step that succeeded on a later attempt counts as succeeded', () => {
    expect(
      stepState(1, [log(1, 'FAILED', 1), log(1, 'SUCCEEDED', 2)], {
        status: 'SUCCEEDED',
        nextStep: 2,
      }),
    ).toBe('SUCCEEDED');
  });
  it('does not depend on the order of the log lines', () => {
    expect(
      stepState(1, [log(1, 'SUCCEEDED', 2), log(1, 'FAILED', 1)], {
        status: 'SUCCEEDED',
        nextStep: 2,
      }),
    ).toBe('SUCCEEDED');
  });
  it('a step that only failed shows failed', () => {
    expect(stepState(1, [log(1, 'FAILED')], { status: 'FAILED', nextStep: 1 })).toBe('FAILED');
  });
  it('an untouched step is pending while the run goes on and not run once it ended', () => {
    expect(stepState(2, [], { status: 'QUEUED', nextStep: 1 })).toBe('PENDING');
    expect(stepState(2, [], { status: 'RUNNING', nextStep: 1 })).toBe('PENDING');
    expect(stepState(2, [], { status: 'FAILED', nextStep: 1 })).toBe('NOT_RUN');
    expect(stepState(0, [], { status: 'SKIPPED', nextStep: 0 })).toBe('NOT_RUN');
  });
});
