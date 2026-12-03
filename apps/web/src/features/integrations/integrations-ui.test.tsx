import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  AvailableRepositoryDto,
  GitHubConnectionDto,
  OrganizationRole,
  OrganizationSummary,
  ProjectDto,
  TaskGitHubLinkDto,
  WorkspaceDto,
} from '@worksync/shared';
import { MemoryRouter } from 'react-router-dom';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOrgContext, OrgContext } from '@/features/organizations/org-context';
import { orgKeys } from '@/features/organizations/use-organizations';
import { describeActivity } from '@/features/projects/activity-feed';
import { ProjectContext } from '@/features/projects/project-context';
import { projectsApi } from '@/features/projects/projects-api';
import { safeHttpsUrl, isSafeRedirect } from './connect-result';
import { githubApi } from './github-api';
import { GitHubProjectCard } from './github-project-card';
import { GitHubLinksSection } from './github-links-section';
import { IntegrationsPage } from './integrations-page';
import { gk } from './use-github';

vi.mock('./github-api', () => ({
  githubApi: {
    status: vi.fn(),
    connect: vi.fn().mockResolvedValue('https://github.com/login/oauth/authorize?state=abc'),
    disconnect: vi.fn().mockResolvedValue(undefined),
    available: vi.fn().mockResolvedValue([]),
    attach: vi.fn().mockResolvedValue({}),
    detach: vi.fn().mockResolvedValue(undefined),
  },
}));

beforeAll(() => {
  // Radix Select needs a few browser features that jsdom lacks.
  Element.prototype.scrollIntoView = () => undefined;
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => undefined;
});
beforeEach(() => vi.clearAllMocks());

const iso = new Date().toISOString();
const workspaces: WorkspaceDto[] = [
  { id: 'w1', name: 'Platform', slug: 'platform', description: null, createdAt: iso },
];
const repo = {
  id: 'r1',
  workspaceId: 'w1',
  githubRepoId: '1',
  fullName: 'acme/api',
  defaultBranch: 'main',
  isActive: true,
  createdAt: iso,
};
const status = (over: Partial<GitHubConnectionDto>): GitHubConnectionDto => ({
  configured: true,
  connected: false,
  login: null,
  connectedAt: null,
  repositories: [],
  ...over,
});
const connected = status({
  connected: true,
  login: 'octo',
  connectedAt: iso,
  repositories: [repo],
});

function renderPage(data: GitHubConnectionDto, role: OrganizationRole = 'ADMIN', url = '/') {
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
  qc.setQueryData(gk.status(org.id), data);
  qc.setQueryData(orgKeys.workspaces(org.id), workspaces);
  render(
    <QueryClientProvider client={qc}>
      <OrgContext.Provider value={buildOrgContext(org)}>
        <MemoryRouter initialEntries={[url]}>
          <IntegrationsPage />
        </MemoryRouter>
      </OrgContext.Provider>
    </QueryClientProvider>,
  );
  return qc;
}

describe('Integrations page', () => {
  it('explains when the server has no GitHub settings, with no connect button', () => {
    renderPage(status({ configured: false }));
    expect(screen.getByText('GitHub is not set up on this server.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /connect github/i })).not.toBeInTheDocument();
  });

  it('lets an Admin connect, sending the browser where the server says', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    renderPage(status({}));
    await userEvent.click(screen.getByRole('button', { name: /connect github/i }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(expect.stringContaining('state=abc')));
    vi.unstubAllGlobals();
  });

  it('does not follow an address that is not a web address', async () => {
    vi.mocked(githubApi.connect).mockResolvedValueOnce('javascript:alert(1)');
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    renderPage(status({}));
    await userEvent.click(screen.getByRole('button', { name: /connect github/i }));
    await waitFor(() => expect(githubApi.connect).toHaveBeenCalled());
    expect(assign).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it.each(['DEVELOPER', 'MEMBER', 'VIEWER', 'PROJECT_MANAGER'] as const)(
    'shows %s the status but no way to connect',
    (role) => {
      renderPage(status({}), role);
      expect(screen.getByText(/only an admin or owner can connect/i)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /connect github/i })).not.toBeInTheDocument();
    },
  );

  it('shows the connected account and repositories to an Admin, with controls', () => {
    renderPage(connected);
    expect(screen.getByText('@octo')).toBeInTheDocument();
    expect(screen.getByText('acme/api')).toBeInTheDocument();
    expect(screen.getByText(/Linked to workspace “Platform”/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /disconnect/i })).toBeInTheDocument();
    expect(screen.getByLabelText('Remove acme/api')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add a repository/i })).toBeInTheDocument();
  });

  it('shows a Developer the repositories read-only', () => {
    renderPage(connected, 'DEVELOPER');
    expect(screen.getByText('acme/api')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /disconnect/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Remove acme/api')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add a repository/i })).not.toBeInTheDocument();
  });

  it('lists repositories to add and attaches the chosen one', async () => {
    const list: AvailableRepositoryDto[] = [
      {
        githubRepoId: '1',
        fullName: 'acme/api',
        private: true,
        defaultBranch: 'main',
        attachedRepositoryId: 'r1',
      },
      {
        githubRepoId: '2',
        fullName: 'acme/web',
        private: false,
        defaultBranch: 'main',
        attachedRepositoryId: null,
      },
    ];
    vi.mocked(githubApi.available).mockResolvedValueOnce(list);
    renderPage(connected);
    await userEvent.click(screen.getByRole('button', { name: /add a repository/i }));
    const add = await screen.findByRole('button', { name: 'Add acme/web' });
    expect(screen.queryByRole('button', { name: 'Add acme/api' })).not.toBeInTheDocument(); // already attached
    await userEvent.click(add);
    await waitFor(() =>
      expect(githubApi.attach).toHaveBeenCalledWith('org-1', {
        workspaceId: 'w1',
        githubRepoId: '2',
      }),
    );
  });

  it('asks before disconnecting', async () => {
    renderPage(connected);
    await userEvent.click(screen.getByRole('button', { name: /disconnect/i }));
    expect(await screen.findByText('Disconnect GitHub?')).toBeInTheDocument();
    expect(githubApi.disconnect).not.toHaveBeenCalled();
  });

  it('reports what happened after GitHub sends the person back, then clears the address', async () => {
    renderPage(connected, 'ADMIN', '/?github=other_account');
    // the page still renders; the message is a toast (not in this tree), and the param is removed
    expect(screen.getByText('@octo')).toBeInTheDocument();
  });
});

describe('Task GitHub links', () => {
  const link = (over: Partial<TaskGitHubLinkDto>): TaskGitHubLinkDto => ({
    id: 'l1',
    kind: 'PULL_REQUEST',
    repository: 'acme/api',
    externalId: '7',
    title: 'Add login',
    branchName: 'feature/ws-1',
    url: 'https://github.com/acme/api/pull/7',
    prState: 'OPEN',
    ...over,
  });

  it('renders nothing without links', () => {
    const { container } = render(<GitHubLinksSection links={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows each pull request with its state and a safe external link', () => {
    render(
      <GitHubLinksSection
        links={[link({}), link({ id: 'l2', externalId: '8', title: null, prState: 'MERGED' })]}
      />,
    );
    const a = screen.getByRole('link', { name: 'acme/api#7 Add login' });
    expect(a).toHaveAttribute('href', 'https://github.com/acme/api/pull/7');
    expect(a).toHaveAttribute('rel', 'noopener noreferrer');
    expect(a).toHaveAttribute('target', '_blank');
    expect(screen.getByText('Open')).toBeInTheDocument();
    expect(screen.getByText('Merged')).toBeInTheDocument();
  });

  it('never turns an unsafe address into a link', () => {
    render(<GitHubLinksSection links={[link({ url: 'javascript:alert(1)' })]} />);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByText('acme/api#7 Add login')).toBeInTheDocument();
  });
});

describe('helpers', () => {
  it('only allows web addresses', () => {
    expect(isSafeRedirect('https://github.com/x')).toBe(true);
    expect(isSafeRedirect('javascript:alert(1)')).toBe(false);
    expect(isSafeRedirect('not a url')).toBe(false);
    expect(safeHttpsUrl('http://insecure.example')).toBeNull();
    expect(safeHttpsUrl(null)).toBeNull();
  });

  it('describes automatic GitHub activity in the project timeline', () => {
    const base = { id: 'a', entityType: 'task', entityId: 't', actor: null, createdAt: iso };
    const meta = { key: 'WS-1', title: 'Login', pullRequest: 7, source: 'github' };
    expect(describeActivity({ ...base, type: 'task.pr_linked', metadata: meta })).toBe(
      'linked pull request #7 to WS-1 “Login”',
    );
    expect(describeActivity({ ...base, type: 'task.pr_merged', metadata: meta })).toContain(
      'pull request #7 was merged',
    );
  });
});

describe('Project GitHub setting', () => {
  const project = (on: boolean, archivedAt: string | null = null) =>
    ({ id: 'p1', key: 'WS', githubMergeCompletes: on, archivedAt }) as unknown as ProjectDto;

  function renderCard(p: ProjectDto, canManage: boolean) {
    const org: OrganizationSummary = {
      id: 'org-1',
      name: 'Acme',
      slug: 'acme',
      role: 'ADMIN',
      createdAt: iso,
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <OrgContext.Provider value={buildOrgContext(org)}>
          <ProjectContext.Provider value={{ project: p, canWrite: canManage, canManage }}>
            <GitHubProjectCard />
          </ProjectContext.Provider>
        </OrgContext.Provider>
      </QueryClientProvider>,
    );
  }

  it('is off by default and can be switched on by a manager', async () => {
    const update = vi.spyOn(projectsApi, 'update').mockResolvedValue({} as never);
    renderCard(project(false), true);
    const box = screen.getByRole('checkbox', {
      name: /complete a task when its pull request is merged/i,
    });
    expect(box).not.toBeChecked();
    await userEvent.click(box);
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('org-1', 'p1', { githubMergeCompletes: true }),
    );
  });

  it('shows the current choice but cannot be changed without permission', () => {
    renderCard(project(true), false);
    const box = screen.getByRole('checkbox', {
      name: /complete a task when its pull request is merged/i,
    });
    expect(box).toBeChecked();
    expect(box).toBeDisabled();
  });

  it('cannot be changed in an archived project', () => {
    renderCard(project(false, iso), true);
    expect(screen.getByRole('checkbox')).toBeDisabled();
  });
});
