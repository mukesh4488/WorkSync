import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  RT_NOTIFICATION,
  type NotificationDto,
  type NotificationListDto,
  type OrganizationSummary,
} from '@worksync/shared';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOrgContext, OrgContext } from '@/features/organizations/org-context';
import { makeFakeSocket } from '@/features/realtime/fake-socket';
import { RealtimeProvider } from '@/features/realtime/realtime-provider';
import { ApiError } from '@/lib/api';
import { NotificationBell } from './notification-bell';
import { badgeText, notificationPath, timeAgo } from './notification-meta';
import { NotificationPreferencesPage } from './notification-preferences-page';
import { notificationsApi } from './notifications-api';
import { NotificationsPage } from './notifications-page';

vi.mock('./notifications-api', () => ({
  notificationsApi: {
    list: vi.fn(),
    unread: vi.fn(),
    markRead: vi.fn(),
    markAllRead: vi.fn(),
    preferences: vi.fn(),
    updatePreferences: vi.fn(),
  },
}));
const fake = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@/features/realtime/create-socket', () => ({ createSocket: () => fake.current }));
vi.mock('@/lib/toast-error', () => ({ toastError: vi.fn() }));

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

const api = vi.mocked(notificationsApi);
const iso = new Date().toISOString();
const ORG = 'org-1';
const T = '0190d0a0-0000-7000-8000-0000000000a1';
const P = '0190d0a0-0000-7000-8000-0000000000b1';
const W = '0190d0a0-0000-7000-8000-0000000000c1';
const X = '0190d0a0-0000-7000-8000-0000000000d1';
const C = '0190d0a0-0000-7000-8000-0000000000e1';
const M = '0190d0a0-0000-7000-8000-0000000000f1';

type Available = Extract<NotificationDto, { available: true }>;
const task = (id = 'n1', over: Partial<Available> = {}): NotificationDto => ({
  id,
  available: true,
  type: 'TASK_ASSIGNED',
  actorId: null,
  ref: { taskId: T, projectId: P },
  createdAt: iso,
  readAt: null,
  ...over,
});
const run = (id = 'n2'): NotificationDto => ({
  id,
  available: true,
  type: 'WORKFLOW_RUN_FAILED',
  actorId: null,
  ref: { workflowId: W, executionId: X },
  createdAt: iso,
  readAt: iso,
});
const chat = (id = 'n3'): NotificationDto => ({
  id,
  available: true,
  type: 'CHAT_MENTION',
  actorId: null,
  ref: { channelId: C, messageId: M },
  createdAt: iso,
  readAt: null,
});
const gone = (id = 'n4'): NotificationDto => ({
  id,
  available: false,
  createdAt: iso,
  readAt: null,
});
const page = (
  notifications: NotificationDto[],
  nextCursor: string | null = null,
): NotificationListDto => ({
  notifications,
  nextCursor,
});

function Where() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname + l.search}</p>;
}
function renderUi(ui: ReactElement, orgId = ORG, qc?: QueryClient) {
  const org: OrganizationSummary = {
    id: orgId,
    name: 'Acme',
    slug: 'acme',
    role: 'MEMBER',
    createdAt: iso,
  };
  const client = qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <OrgContext.Provider value={buildOrgContext(org)}>
        <MemoryRouter initialEntries={['/o/acme/start']}>
          <Routes>
            <Route path="/o/acme/start" element={ui} />
            <Route path="*" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </OrgContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, client };
}
const bell = (orgId = ORG) => <NotificationBell orgId={orgId} basePath="/o/acme" />;

describe('helpers', () => {
  it('caps the badge at 99+', () => {
    expect(badgeText(5, false)).toBe('5');
    expect(badgeText(99, false)).toBe('99');
    expect(badgeText(99, true)).toBe('99+');
    expect(badgeText(150, false)).toBe('99+');
  });
  it('builds a link from ids only', () => {
    const t = task() as Available;
    expect(notificationPath('/o/acme', t)).toBe(`/o/acme/projects/${P}/board?task=${T}`);
    expect(notificationPath('/o/acme', run() as Available)).toBe(
      `/o/acme/automations/${W}/history/${X}`,
    );
    expect(notificationPath('/o/acme', chat() as Available)).toBe(`/o/acme/messages/${C}`);
  });
  it('says how long ago', () => {
    const now = Date.parse(iso);
    expect(timeAgo(iso, now + 5_000)).toBe('just now');
    expect(timeAgo(iso, now + 5 * 60_000)).toBe('5 min ago');
    expect(timeAgo(iso, now + 3 * 3_600_000)).toBe('3 h ago');
    expect(timeAgo(iso, now + 2 * 86_400_000)).toBe('2 d ago');
  });
});

describe('the bell', () => {
  it('shows the unread count, and no badge at zero', async () => {
    api.unread.mockResolvedValue({ count: 3, capped: false });
    const { unmount } = renderUi(bell());
    expect(await screen.findByTestId('unread-badge')).toHaveTextContent('3');
    expect(screen.getByRole('button', { name: 'Notifications, 3 unread' })).toBeInTheDocument();
    unmount();
    api.unread.mockResolvedValue({ count: 0, capped: false });
    renderUi(bell());
    await waitFor(() => expect(api.unread).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('unread-badge')).toBeNull();
  });

  it('shows 99+ when the server says the count is capped', async () => {
    api.unread.mockResolvedValue({ count: 99, capped: true });
    renderUi(bell());
    expect(await screen.findByTestId('unread-badge')).toHaveTextContent('99+');
  });

  it('opens the list with fixed wording, unread dots, and no content from the things it points to', async () => {
    api.unread.mockResolvedValue({ count: 2, capped: false });
    api.list.mockResolvedValue(page([task(), run(), chat(), gone()]));
    renderUi(bell());
    await userEvent.click(await screen.findByRole('button', { name: /Notifications, 2 unread/ }));
    expect(await screen.findByText('A task was assigned to you')).toBeInTheDocument();
    expect(screen.getByText('An automation run failed')).toBeInTheDocument();
    expect(screen.getByText('You were mentioned in a chat')).toBeInTheDocument();
    const items = screen.getAllByRole('listitem');
    expect(items[0]).toHaveAttribute('data-unread', 'true');
    expect(items[1]).toHaveAttribute('data-unread', 'false');
    // the inaccessible one: no link, no title, no ids
    const hidden = screen.getByTestId('notification-unavailable');
    expect(hidden).toHaveTextContent('no longer available');
    expect(within(hidden).queryByRole('link')).toBeNull();
    expect(document.body.textContent).not.toContain(T);
    expect(document.body.textContent).not.toContain(C);
  });

  it('marks one as read and goes to it when clicked (and not again if already read)', async () => {
    api.unread.mockResolvedValue({ count: 1, capped: false });
    api.list.mockResolvedValue(page([task('n1'), run('n2')]));
    api.markRead.mockResolvedValue(undefined);
    renderUi(bell());
    await userEvent.click(await screen.findByRole('button', { name: /Notifications, 1 unread/ }));
    await userEvent.click(await screen.findByRole('link', { name: /A task was assigned/ }));
    expect(api.markRead).toHaveBeenCalledWith(ORG, 'n1');
    expect(await screen.findByTestId('where')).toHaveTextContent(
      `/o/acme/projects/${P}/board?task=${T}`,
    );
  });

  it('does not mark an already-read item again', async () => {
    api.unread.mockResolvedValue({ count: 0, capped: false });
    api.list.mockResolvedValue(page([run('n2')]));
    renderUi(bell());
    await userEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    await userEvent.click(await screen.findByRole('link', { name: /automation run failed/ }));
    expect(api.markRead).not.toHaveBeenCalled();
    expect(await screen.findByTestId('where')).toHaveTextContent(
      `/o/acme/automations/${W}/history/${X}`,
    );
  });

  it('marks all as read and re-reads the count from the server', async () => {
    api.unread
      .mockResolvedValueOnce({ count: 2, capped: false })
      .mockResolvedValue({ count: 0, capped: false });
    api.list.mockResolvedValue(page([task(), chat()]));
    api.markAllRead.mockResolvedValue({ marked: 2 });
    renderUi(bell());
    await userEvent.click(await screen.findByRole('button', { name: /Notifications, 2 unread/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Mark all as read' }));
    expect(api.markAllRead).toHaveBeenCalledWith(ORG);
    await waitFor(() => expect(screen.queryByTestId('unread-badge')).toBeNull());
  });

  it('shows loading, empty, error (with retry) and permission states', async () => {
    api.unread.mockResolvedValue({ count: 0, capped: false });
    api.list.mockReturnValue(new Promise(() => undefined));
    const a = renderUi(bell());
    await userEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText('Loading notifications…')).toBeInTheDocument();
    a.unmount();

    api.list.mockResolvedValue(page([]));
    const b = renderUi(bell());
    await userEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText('You have no notifications yet.')).toBeInTheDocument();
    b.unmount();

    api.list.mockRejectedValueOnce(new ApiError(500, 'boom')).mockResolvedValue(page([task()]));
    renderUi(bell());
    await userEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText('Notifications could not be loaded.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('A task was assigned to you')).toBeInTheDocument();
  });

  it('explains a permission error without offering a retry', async () => {
    api.unread.mockRejectedValue(new ApiError(403, 'no'));
    api.list.mockRejectedValue(new ApiError(403, 'no'));
    renderUi(bell());
    await userEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText(/do not have access to notifications/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.queryByTestId('unread-badge')).toBeNull();
  });
});

describe('the notifications page', () => {
  it('pages through the list with "Load more" using the cursor', async () => {
    api.unread.mockResolvedValue({ count: 1, capped: false });
    api.list
      .mockResolvedValueOnce(page([task('n1')], 'n1'))
      .mockResolvedValueOnce(page([chat('n0')], null));
    renderUi(<NotificationsPage />);
    expect(await screen.findByText('A task was assigned to you')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('You were mentioned in a chat')).toBeInTheDocument();
    expect(api.list).toHaveBeenLastCalledWith(ORG, { before: 'n1', limit: 20, unreadOnly: false });
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('filters to unread only, and marks all read', async () => {
    api.unread.mockResolvedValue({ count: 1, capped: false });
    api.list.mockImplementation(async (_org, q) => page(q.unreadOnly ? [] : [task()]));
    api.markAllRead.mockResolvedValue({ marked: 1 });
    renderUi(<NotificationsPage />);
    await screen.findByText('A task was assigned to you');
    await userEvent.click(screen.getByRole('button', { name: 'Unread only' }));
    await waitFor(() =>
      expect(api.list).toHaveBeenLastCalledWith(ORG, expect.objectContaining({ unreadOnly: true })),
    );
    expect(await screen.findByText('You have no unread notifications.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Mark all as read' }));
    expect(api.markAllRead).toHaveBeenCalledWith(ORG);
  });

  it('shows an unavailable item as a quiet line, never as a link', async () => {
    api.unread.mockResolvedValue({ count: 0, capped: false });
    api.list.mockResolvedValue(page([gone()]));
    renderUi(<NotificationsPage />);
    expect(await screen.findByTestId('notification-unavailable')).toBeInTheDocument();
    expect(screen.queryAllByRole('link', { name: /assigned|mentioned|failed/ })).toHaveLength(0);
  });
});

describe('preferences', () => {
  const prefs = (assigned = true) => ({
    preferences: [
      { type: 'TASK_ASSIGNED' as const, inApp: assigned },
      { type: 'WORKFLOW_RUN_FAILED' as const, inApp: true },
      { type: 'CHAT_MENTION' as const, inApp: true },
    ],
  });

  it('lists every kind and saves one change at a time', async () => {
    api.preferences.mockResolvedValueOnce(prefs()).mockResolvedValue(prefs(false)); // the server's state after saving
    api.updatePreferences.mockResolvedValue(prefs(false));
    renderUi(<NotificationPreferencesPage />);
    const box = await screen.findByRole('checkbox', { name: 'Task assigned to me' });
    expect(box).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Automation run failed/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Mentioned in a chat' })).toBeChecked();
    await userEvent.click(box);
    expect(api.updatePreferences).toHaveBeenCalledWith(ORG, {
      preferences: [{ type: 'TASK_ASSIGNED', inApp: false }],
    });
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: 'Task assigned to me' })).not.toBeChecked(),
    );
  });

  it('shows the server state again when saving fails', async () => {
    api.preferences.mockResolvedValue(prefs());
    api.updatePreferences.mockRejectedValue(new ApiError(500, 'boom'));
    renderUi(<NotificationPreferencesPage />);
    const box = await screen.findByRole('checkbox', { name: 'Task assigned to me' });
    await userEvent.click(box);
    await waitFor(() => expect(api.updatePreferences).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: 'Task assigned to me' })).toBeChecked(),
    );
  });

  it('shows an error when preferences cannot be loaded', async () => {
    api.preferences.mockRejectedValue(new ApiError(500, 'boom'));
    renderUi(<NotificationPreferencesPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
  });
});

describe('live hints, reconnect and organization switching', () => {
  function live(orgId = ORG) {
    const s = makeFakeSocket();
    fake.current = s.socket;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const org: OrganizationSummary = {
      id: orgId,
      name: 'Acme',
      slug: 'acme',
      role: 'MEMBER',
      createdAt: iso,
    };
    const view = render(
      <QueryClientProvider client={client}>
        <OrgContext.Provider value={buildOrgContext(org)}>
          <MemoryRouter>
            <RealtimeProvider orgId={orgId}>
              <NotificationBell orgId={orgId} basePath="/o/acme" />
            </RealtimeProvider>
          </MemoryRouter>
        </OrgContext.Provider>
      </QueryClientProvider>,
    );
    return { s, client, ...view };
  }

  it('re-reads the count from the server when a hint arrives (the hint itself carries no count)', async () => {
    api.unread
      .mockResolvedValueOnce({ count: 0, capped: false })
      .mockResolvedValue({ count: 4, capped: false });
    const { s } = live();
    await waitFor(() => expect(api.unread).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('unread-badge')).toBeNull();
    act(() => s.receive(RT_NOTIFICATION, { organizationId: ORG, notificationId: 'n9' }));
    expect(await screen.findByTestId('unread-badge')).toHaveTextContent('4');
    expect(api.unread).toHaveBeenCalledTimes(2);
  });

  it('ignores hints about another organization', async () => {
    api.unread.mockResolvedValue({ count: 0, capped: false });
    const { s } = live();
    await waitFor(() => expect(api.unread).toHaveBeenCalledTimes(1));
    act(() => s.receive(RT_NOTIFICATION, { organizationId: 'org-2', notificationId: 'n9' }));
    await new Promise((r) => setTimeout(r, 100));
    expect(api.unread).toHaveBeenCalledTimes(1);
  });

  it('catches up after a reconnect, so a hint missed while offline is not lost', async () => {
    api.unread
      .mockResolvedValueOnce({ count: 0, capped: false })
      .mockResolvedValue({ count: 2, capped: false });
    const { s } = live();
    await waitFor(() => expect(api.unread).toHaveBeenCalledTimes(1));
    act(() => s.receive('connect'));
    act(() => s.receive('disconnect', 'transport close'));
    act(() => s.receive('connect')); // reconnected: the provider refreshes the organization's data
    expect(await screen.findByTestId('unread-badge')).toHaveTextContent('2');
  });

  it('works without any hint: the count is fetched on page load', async () => {
    api.unread.mockResolvedValue({ count: 7, capped: false });
    live();
    expect(await screen.findByTestId('unread-badge')).toHaveTextContent('7');
  });

  it('keeps organizations apart when switching', async () => {
    api.unread.mockImplementation(async (orgId) =>
      orgId === 'org-A' ? { count: 5, capped: false } : { count: 1, capped: false },
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (orgId: string) => {
      const org: OrganizationSummary = {
        id: orgId,
        name: orgId,
        slug: 'acme',
        role: 'MEMBER',
        createdAt: iso,
      };
      return (
        <QueryClientProvider client={client}>
          <OrgContext.Provider value={buildOrgContext(org)}>
            <MemoryRouter>
              <NotificationBell key={orgId} orgId={orgId} basePath="/o/acme" />
            </MemoryRouter>
          </OrgContext.Provider>
        </QueryClientProvider>
      );
    };
    const { rerender } = render(tree('org-A'));
    expect(await screen.findByTestId('unread-badge')).toHaveTextContent('5');
    rerender(tree('org-B'));
    await waitFor(() => expect(screen.getByTestId('unread-badge')).toHaveTextContent('1'));
    expect(api.unread).toHaveBeenCalledWith('org-B');
    expect(screen.queryByText('5')).toBeNull();
  });
});
