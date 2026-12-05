import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { RT_EVICTED, RT_JOIN_ORG, RT_NOTIFICATION, RT_ORG_CHANGED } from '@worksync/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orgKeys } from '@/features/organizations/use-organizations';
import { makeFakeSocket } from './fake-socket';
import { useRealtime } from './realtime-context';
import { RealtimeProvider } from './realtime-provider';

const fake = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('./create-socket', () => ({ createSocket: () => fake.current }));
const refreshSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  refreshSession,
}));

function Status() {
  return <p>status: {useRealtime()?.status}</p>;
}

function setup() {
  const s = makeFakeSocket();
  fake.current = s.socket;
  const queryClient = new QueryClient();
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RealtimeProvider orgId="org-1">
        <Status />
      </RealtimeProvider>
    </QueryClientProvider>,
  );
  return { s, invalidate, ...view };
}

const orgRefreshes = (invalidate: { mock: { calls: unknown[][] } }) =>
  invalidate.mock.calls.filter(
    (c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey) === '["orgs","org-1"]',
  ).length;

describe('RealtimeProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    refreshSession.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('connects, joins the organization and reports "live" once the server accepts', () => {
    const { s } = setup();
    expect(s.mocks.connect).toHaveBeenCalledTimes(1);
    expect(screen.getByText('status: connecting')).toBeInTheDocument();
    act(() => s.receive('connect'));
    expect(s.emitted).toContainEqual({ event: RT_JOIN_ORG, payload: { organizationId: 'org-1' } });
    expect(screen.getByText('status: live')).toBeInTheDocument();
  });

  it('shows "offline" when the server refuses the join (for example access was removed)', () => {
    const { s } = setup();
    s.setAck({ ok: false, error: 'not_found' });
    act(() => s.receive('connect'));
    expect(screen.getByText('status: offline')).toBeInTheDocument();
  });

  it('turns a burst of changes into ONE refresh of the organization data', () => {
    const { s, invalidate } = setup();
    act(() => s.receive('connect'));
    const change = { organizationId: 'org-1', projectId: 'p', taskId: 't', actorId: 'u' };
    act(() => {
      s.receive(RT_ORG_CHANGED, change);
      s.receive(RT_ORG_CHANGED, change);
      s.receive(RT_ORG_CHANGED, change);
    });
    expect(orgRefreshes(invalidate)).toBe(0); // waits a moment first
    act(() => void vi.advanceTimersByTime(300));
    expect(orgRefreshes(invalidate)).toBe(1);
  });

  it('re-reads notifications at once when a notification hint arrives for this organization', () => {
    const { s, invalidate } = setup();
    act(() => s.receive('connect'));
    act(() => s.receive(RT_NOTIFICATION, { organizationId: 'org-1', notificationId: 'n1' }));
    const keys = invalidate.mock.calls.map((c) =>
      JSON.stringify((c[0] as { queryKey: unknown }).queryKey),
    );
    expect(keys).toContain('["orgs","org-1","notifications"]');
  });

  it('ignores notification hints for other organizations, and stops listening on unmount', () => {
    const { s, invalidate, unmount } = setup();
    act(() => s.receive('connect'));
    act(() => s.receive(RT_NOTIFICATION, { organizationId: 'org-2', notificationId: 'n1' }));
    expect(invalidate).not.toHaveBeenCalled();
    expect(s.listenerCount(RT_NOTIFICATION)).toBe(1);
    unmount();
    expect(s.listenerCount(RT_NOTIFICATION)).toBe(0);
  });

  it('ignores announcements about other organizations', () => {
    const { s, invalidate } = setup();
    act(() => s.receive('connect'));
    act(() => s.receive(RT_ORG_CHANGED, { organizationId: 'org-2', actorId: 'u' }));
    act(() => void vi.advanceTimersByTime(500));
    expect(orgRefreshes(invalidate)).toBe(0);
  });

  it('catches up after a reconnect, but not on the very first connect', () => {
    const { s, invalidate } = setup();
    act(() => s.receive('connect'));
    act(() => void vi.advanceTimersByTime(500));
    expect(orgRefreshes(invalidate)).toBe(0);
    act(() => s.receive('disconnect', 'transport close'));
    expect(screen.getByText('status: offline')).toBeInTheDocument();
    act(() => s.receive('connect'));
    act(() => void vi.advanceTimersByTime(500));
    expect(orgRefreshes(invalidate)).toBe(1);
    expect(screen.getByText('status: live')).toBeInTheDocument();
  });

  it('refreshes the sign-in once and reconnects when the session has expired', async () => {
    vi.useRealTimers();
    refreshSession.mockResolvedValue(true);
    const { s } = setup();
    const before = s.mocks.connect.mock.calls.length;
    await act(async () => {
      s.receive('connect_error', new Error('unauthorized'));
      s.receive('connect_error', new Error('unauthorized')); // a second one must not start another refresh
    });
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(s.mocks.connect.mock.calls.length).toBe(before + 1);
  });

  it('does not reconnect when the session cannot be renewed', async () => {
    vi.useRealTimers();
    refreshSession.mockResolvedValue(false);
    const { s } = setup();
    const before = s.mocks.connect.mock.calls.length;
    await act(async () => s.receive('connect_error', new Error('unauthorized')));
    expect(s.mocks.connect.mock.calls.length).toBe(before);
  });

  it('re-checks the organization list when the server says access was removed', () => {
    const { s, invalidate } = setup();
    act(() => s.receive(RT_EVICTED, { organizationId: 'org-1' }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: orgKeys.all });
  });

  it('closes the connection and stops listening when the screen goes away', () => {
    const { s, unmount } = setup();
    expect(s.listenerCount(RT_ORG_CHANGED)).toBe(1);
    unmount();
    expect(s.mocks.disconnect).toHaveBeenCalled();
    expect(s.listenerCount(RT_ORG_CHANGED)).toBe(0);
    expect(s.listenerCount('connect')).toBe(0);
  });
});
