import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  AiRisksDto,
  AiStatusDto,
  AiSummaryDto,
  AiUnavailableReason,
  OrganizationSummary,
  RiskIndicator,
} from '@worksync/shared';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOrgContext, OrgContext } from '@/features/organizations/org-context';
import { ApiError } from '@/lib/api';
import { aiApi } from './ai-api';
import { AiRisksPanel, AiSummaryPanel, aiErrorText } from './ai-panels';

vi.mock('./ai-api', () => ({ aiApi: { status: vi.fn(), summarize: vi.fn(), risks: vi.fn() } }));
const api = vi.mocked(aiApi);

const PROJECT = '0190d0a0-0000-7000-8000-0000000000b1';
const status = (configured: boolean): AiStatusDto => ({
  configured,
  provider: configured ? 'anthropic' : null,
  limits: { userRequestsPer10Minutes: 20, maxOutputCharacters: 4000 },
});
const summary = (text: string): AiSummaryDto => ({
  kind: 'project',
  targetId: PROJECT,
  text,
  generatedAt: '2026-12-05T10:00:00.000Z',
  usage: { inputTokens: 100, outputTokens: 40 },
});
const indicator = (over: Partial<RiskIndicator> = {}): RiskIndicator => ({
  id: 'OVERDUE_TASKS',
  severity: 'HIGH',
  title: 'Overdue tasks',
  detail: '4 open tasks are past the due date (40% of 10 open).',
  metrics: { overdue: 4, open: 10, sharePercent: 40 },
  taskKeys: ['API-1', 'API-7'],
  ...over,
});
const risks = (over: Partial<AiRisksDto> = {}): AiRisksDto => ({
  projectId: PROJECT,
  generatedAt: '2026-12-05T10:00:00.000Z',
  level: 'HIGH',
  indicators: [indicator()],
  explanation: { available: true, text: 'Four tasks are overdue.', reason: null },
  ...over,
});

function show(ui: React.ReactElement) {
  const org: OrganizationSummary = {
    id: 'org-1',
    name: 'Acme',
    slug: 'acme',
    role: 'MEMBER',
    createdAt: new Date().toISOString(),
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <OrgContext.Provider value={buildOrgContext(org)}>
        <MemoryRouter>{ui}</MemoryRouter>
      </OrgContext.Provider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  api.status.mockResolvedValue(status(true));
});

describe('AiSummaryPanel', () => {
  it('shows a loading placeholder while the status is read', () => {
    api.status.mockReturnValue(new Promise(() => undefined));
    show(<AiSummaryPanel kind="project" id={PROJECT} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says plainly that AI is not set up, with no button, and calls nothing else', async () => {
    api.status.mockResolvedValue(status(false));
    show(<AiSummaryPanel kind="project" id={PROJECT} />);
    expect(await screen.findByText(/AI is not set up on this server/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(api.summarize).not.toHaveBeenCalled();
  });

  it('says so when the status cannot be read', async () => {
    api.status.mockRejectedValue(new ApiError(500, 'boom'));
    show(<AiSummaryPanel kind="project" id={PROJECT} />);
    expect(await screen.findByText(/Could not check whether AI is available/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('sends nothing until the button is clicked, then asks for exactly that record', async () => {
    api.summarize.mockResolvedValue(summary('The project is on track.'));
    show(<AiSummaryPanel kind="sprint" id="sprint-1" />);
    const button = await screen.findByRole('button', { name: 'Summarize this sprint' });
    expect(api.summarize).not.toHaveBeenCalled();
    await userEvent.click(button);
    expect(api.summarize).toHaveBeenCalledWith('org-1', 'sprint', 'sprint-1');
    const figure = await screen.findByRole('figure', { name: 'AI summary' });
    expect(within(figure).getByText('The project is on track.')).toBeInTheDocument();
    expect(within(figure).getByText(/Written by AI/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate again' })).toBeEnabled();
  });

  it('shows a busy state while the request runs', async () => {
    api.summarize.mockReturnValue(new Promise(() => undefined));
    show(<AiSummaryPanel kind="task" id="t1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Summarize this task' }));
    expect(await screen.findByRole('button', { name: 'Generating…' })).toBeDisabled();
    expect(screen.getByText('Generating a summary…')).toBeInTheDocument();
  });

  it('renders the answer as plain text: markup stays visible text and never becomes elements', async () => {
    const hostile =
      '<img src=x onerror="alert(1)"><script>alert(2)</script> **bold** [link](javascript:alert(3))';
    api.summarize.mockResolvedValue(summary(hostile));
    const { container } = show(<AiSummaryPanel kind="project" id={PROJECT} />);
    await userEvent.click(await screen.findByRole('button', { name: /Summarize/ }));
    const figure = await screen.findByRole('figure', { name: 'AI summary' });
    expect(figure.textContent).toContain(hostile);
    expect(container.querySelector('img, script, a, strong')).toBeNull();
  });

  it('keeps line breaks of the answer', async () => {
    api.summarize.mockResolvedValue(summary('Line one\nLine two'));
    show(<AiSummaryPanel kind="project" id={PROJECT} />);
    await userEvent.click(await screen.findByRole('button', { name: /Summarize/ }));
    const p = (await screen.findByText(/Line one/)) as HTMLElement;
    expect(p.className).toContain('whitespace-pre-wrap');
    expect(p.textContent).toBe('Line one\nLine two');
  });

  it('asks again on "Generate again" and replaces the text', async () => {
    api.summarize
      .mockResolvedValueOnce(summary('First answer'))
      .mockResolvedValueOnce(summary('Second answer'));
    show(<AiSummaryPanel kind="project" id={PROJECT} />);
    await userEvent.click(await screen.findByRole('button', { name: /Summarize/ }));
    await screen.findByText('First answer');
    await userEvent.click(screen.getByRole('button', { name: 'Generate again' }));
    expect(await screen.findByText('Second answer')).toBeInTheDocument();
    expect(screen.queryByText('First answer')).toBeNull();
    expect(api.summarize).toHaveBeenCalledTimes(2);
  });

  it.each([
    [429, 'Too many AI requests. Try later.', 'Too many AI requests. Try later.'],
    [504, 'x', /took too long/],
    [502, 'x', /could not give a usable answer/],
    [503, 'AI is not configured on this server', /AI is not set up on this server\./],
    [503, 'busy', /service is busy/],
  ])('explains a %i failure in plain words and offers a retry', async (code, message, text) => {
    api.summarize
      .mockRejectedValueOnce(new ApiError(code, message))
      .mockResolvedValueOnce(summary('Recovered'));
    show(<AiSummaryPanel kind="project" id={PROJECT} />);
    await userEvent.click(await screen.findByRole('button', { name: /Summarize/ }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(text)).toBeInTheDocument();
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Recovered')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not offer a retry when the item is gone or not allowed', async () => {
    api.summarize.mockRejectedValue(new ApiError(404, 'Task not found'));
    show(<AiSummaryPanel kind="task" id="t1" />);
    await userEvent.click(await screen.findByRole('button', { name: /Summarize/ }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/not found/)).toBeInTheDocument();
    expect(within(alert).queryByRole('button')).toBeNull();
  });

  it('never shows a raw server message for an unexpected failure', async () => {
    api.summarize.mockRejectedValue(new Error('upstream secret detail'));
    show(<AiSummaryPanel kind="project" id={PROJECT} />);
    await userEvent.click(await screen.findByRole('button', { name: /Summarize/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toContain('upstream secret detail');
    expect(alert.textContent).toContain('Something went wrong');
  });

  it('has a lighter inline layout for the task sheet', async () => {
    api.summarize.mockResolvedValue(summary('Task text'));
    show(<AiSummaryPanel kind="task" id="t1" inline />);
    await userEvent.click(await screen.findByRole('button', { name: 'Summarize this task' }));
    expect(await screen.findByText('Task text')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'AI summary' })).toBeInTheDocument();
  });
});

describe('aiErrorText', () => {
  it('uses the server message for a rate limit and a fixed text otherwise', () => {
    expect(aiErrorText(new ApiError(429, 'Slow down'))).toBe('Slow down');
    expect(aiErrorText(new ApiError(403, 'x'))).toBe('You do not have access to this.');
    expect(aiErrorText('nope')).toBe('Something went wrong. Try again.');
  });
});

describe('AiRisksPanel', () => {
  it('requests nothing until clicked, then lists measured risks with text severity labels', async () => {
    api.risks.mockResolvedValue(
      risks({
        indicators: [
          indicator(),
          indicator({
            id: 'BLOCKED_TASKS',
            severity: 'MEDIUM',
            title: 'Blocked tasks',
            taskKeys: [],
          }),
          indicator({ id: 'WORKFLOW_FAILURES', severity: 'LOW', title: 'Failed automations' }),
        ],
      }),
    );
    show(<AiRisksPanel projectId={PROJECT} />);
    const button = await screen.findByRole('button', { name: 'Check risks' });
    expect(api.risks).not.toHaveBeenCalled();
    await userEvent.click(button);
    expect(api.risks).toHaveBeenCalledWith('org-1', PROJECT);
    const list = await screen.findByRole('list', { name: 'Measured risks' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(within(items[0]!).getByText('High')).toBeInTheDocument();
    expect(within(items[0]!).getByText('Overdue tasks')).toBeInTheDocument();
    expect(within(items[0]!).getByText(/4 open tasks are past the due date/)).toBeInTheDocument();
    expect(within(items[0]!).getByText('For example: API-1, API-7')).toBeInTheDocument();
    expect(within(items[1]!).getByText('Medium')).toBeInTheDocument();
    expect(within(items[1]!).queryByText(/For example/)).toBeNull();
    expect(within(items[2]!).getByText('Low')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
  });

  it('shows the written explanation as plain text', async () => {
    const hostile = '<b>Four</b> tasks are overdue. <img src=x onerror=alert(1)>';
    api.risks.mockResolvedValue(
      risks({ explanation: { available: true, text: hostile, reason: null } }),
    );
    const { container } = show(<AiRisksPanel projectId={PROJECT} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Check risks' }));
    const section = await screen.findByRole('region', { name: 'AI explanation' });
    expect(section.textContent).toContain(hostile);
    expect(container.querySelector('img, b, script')).toBeNull();
    expect(within(section).getByText(/Written by AI/)).toBeInTheDocument();
  });

  it.each<[AiUnavailableReason, RegExp]>([
    ['not_configured', /AI is not set up on this server/],
    ['timeout', /took too long/],
    ['provider_error', /could not answer right now/],
    ['rate_limited_by_provider', /service is busy/],
    ['withheld', /numbers that were not measured/],
  ])(
    'still shows the measured risks when the explanation is unavailable (%s)',
    async (reason, text) => {
      api.risks.mockResolvedValue(risks({ explanation: { available: false, text: null, reason } }));
      show(<AiRisksPanel projectId={PROJECT} />);
      await userEvent.click(await screen.findByRole('button', { name: 'Check risks' }));
      const section = await screen.findByRole('region', { name: 'AI explanation' });
      expect(within(section).getByText(text)).toBeInTheDocument();
      expect(screen.getByRole('list', { name: 'Measured risks' })).toBeInTheDocument();
      expect(screen.getByText(/measured risks above are still accurate/)).toBeInTheDocument();
    },
  );

  it('works without AI: the hint says the measurements need no AI and the check still runs', async () => {
    api.status.mockResolvedValue(status(false));
    api.risks.mockResolvedValue(
      risks({ explanation: { available: false, text: null, reason: 'not_configured' } }),
    );
    show(<AiRisksPanel projectId={PROJECT} />);
    expect(await screen.findByText(/measurements work without AI/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Check risks' }));
    expect(await screen.findByRole('list', { name: 'Measured risks' })).toBeInTheDocument();
  });

  it('says when nothing was measured', async () => {
    api.risks.mockResolvedValue(risks({ level: 'NONE', indicators: [] }));
    show(<AiRisksPanel projectId={PROJECT} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Check risks' }));
    expect(await screen.findByText(/No risks were measured/)).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Measured risks' })).toBeNull();
  });

  it('links to the analytics of this project', async () => {
    api.risks.mockResolvedValue(risks());
    show(<AiRisksPanel projectId={PROJECT} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Check risks' }));
    const link = await screen.findByRole('link', { name: /Open analytics for this project/ });
    expect(link.getAttribute('href')).toBe(`/o/acme/analytics?project=${PROJECT}`);
  });

  it('shows a busy state, then an error with a retry that recovers', async () => {
    let reject: (e: unknown) => void = () => undefined;
    api.risks
      .mockReturnValueOnce(new Promise((_, r) => (reject = r)))
      .mockResolvedValueOnce(risks());
    show(<AiRisksPanel projectId={PROJECT} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Check risks' }));
    expect(await screen.findByRole('button', { name: 'Checking…' })).toBeDisabled();
    reject(new ApiError(429, 'You have used all your AI requests for now.'));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/used all your AI requests/)).toBeInTheDocument();
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole('list', { name: 'Measured risks' })).toBeVisible());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
