import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RT_CHAT_EVICTED,
  RT_CHAT_JOIN,
  RT_CHAT_LEAVE,
  RT_CHAT_MESSAGE,
  RT_CHAT_ONLINE,
  RT_CHAT_TYPING,
} from '@worksync/shared';
import { describe, expect, it, vi } from 'vitest';
import { makeFakeSocket } from '@/features/realtime/fake-socket';
import { RealtimeContext, type RealtimeStatus } from '@/features/realtime/realtime-context';
import { ChatLiveProvider } from './chat-live-provider';
import { useChatLive } from './chat-live-context';
import { channel, message } from './fixtures';
import { ck } from './use-chat';

vi.mock('@/features/auth/use-auth', () => ({ useUser: () => ({ id: 'me' }) }));
vi.mock('./chat-api', () => ({ chatApi: { markRead: vi.fn().mockResolvedValue(undefined) } }));

function Probe() {
  const { online, typing } = useChatLive();
  return (
    <div>
      <span data-testid="online">{[...online].join(',')}</span>
      <span data-testid="typing">{JSON.stringify(typing)}</span>
    </div>
  );
}

function setup(roomIds: string[], status: RealtimeStatus = 'live') {
  const s = makeFakeSocket();
  const qc = new QueryClient();
  const onEvicted = vi.fn();
  const tree = (ids: string[]) => (
    <QueryClientProvider client={qc}>
      <RealtimeContext.Provider value={{ socket: s.socket, status }}>
        <ChatLiveProvider orgId="o1" roomIds={ids} activeChannelId="c1" onEvicted={onEvicted}>
          <Probe />
        </ChatLiveProvider>
      </RealtimeContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree(roomIds));
  return { s, qc, onEvicted, rerender: (ids: string[]) => view.rerender(tree(ids)) };
}

const joins = (s: ReturnType<typeof makeFakeSocket>) =>
  s.emitted
    .filter((e) => e.event === RT_CHAT_JOIN)
    .map((e) => (e.payload as { channelId: string }).channelId);

describe('ChatLiveProvider', () => {
  it('enters the room of every conversation it is given, once', () => {
    const { s, rerender } = setup(['c1', 'c2']);
    expect(joins(s)).toEqual(['c1', 'c2']);
    rerender(['c1', 'c2']);
    expect(joins(s)).toEqual(['c1', 'c2']);
  });

  it('leaves rooms that are no longer wanted and joins new ones', () => {
    const { s, rerender } = setup(['c1', 'c2']);
    rerender(['c2', 'c3']);
    expect(s.emitted.filter((e) => e.event === RT_CHAT_LEAVE).map((e) => e.payload)).toEqual([
      { channelId: 'c1' },
    ]);
    expect(joins(s)).toEqual(['c1', 'c2', 'c3']);
  });

  it('does not join while the connection is down', () => {
    const { s } = setup(['c1'], 'offline');
    expect(joins(s)).toEqual([]);
  });

  it('adds a new message to the loaded history', () => {
    const { s, qc } = setup(['c1']);
    qc.setQueryData(ck.messages('o1', 'c1'), {
      pages: [{ messages: [message({ id: 'a' })], nextCursor: null }],
      pageParams: [null],
    });
    act(() => s.receive(RT_CHAT_MESSAGE, { type: 'created', message: message({ id: 'b' }) }));
    const data = qc.getQueryData<{ pages: { messages: { id: string }[] }[] }>(
      ck.messages('o1', 'c1'),
    );
    expect(data?.pages.flatMap((p) => p.messages.map((m) => m.id))).toContain('b');
  });

  it('bumps unread for a message in a channel that is not on screen', () => {
    const { s, qc } = setup(['c2']);
    qc.setQueryData(ck.channels('o1', 'mine'), [channel({ id: 'c2', unreadCount: 0 })]);
    act(() =>
      s.receive(RT_CHAT_MESSAGE, {
        type: 'created',
        message: message({ id: 'x', channelId: 'c2' }),
      }),
    );
    expect(
      qc.getQueryData<{ unreadCount: number }[]>(ck.channels('o1', 'mine'))?.[0]?.unreadCount,
    ).toBe(1);
  });

  it('tracks who is online and who is typing, but not yourself', () => {
    const { s } = setup(['c1']);
    act(() => s.receive(RT_CHAT_ONLINE, { organizationId: 'o1', userIds: ['u1', 'u2'] }));
    expect(screen.getByTestId('online').textContent).toBe('u1,u2');
    act(() => s.receive(RT_CHAT_ONLINE, { organizationId: 'other', userIds: ['u9'] }));
    expect(screen.getByTestId('online').textContent).toBe('u1,u2');
    act(() => s.receive(RT_CHAT_TYPING, { channelId: 'c1', userId: 'me', name: 'Me' }));
    expect(screen.getByTestId('typing').textContent).toBe('{}');
    act(() => s.receive(RT_CHAT_TYPING, { channelId: 'c1', userId: 'u1', name: 'Ann' }));
    expect(screen.getByTestId('typing').textContent).toContain('Ann');
  });

  it('drops cached history and tells the screen when access is removed', () => {
    const { s, qc, onEvicted } = setup(['c1']);
    qc.setQueryData(ck.messages('o1', 'c1'), { pages: [], pageParams: [] });
    act(() => s.receive(RT_CHAT_EVICTED, { organizationId: 'o1', channelId: 'c1' }));
    expect(qc.getQueryData(ck.messages('o1', 'c1'))).toBeUndefined();
    expect(onEvicted).toHaveBeenCalledWith('c1');
  });

  it('ignores eviction notices for another organization', () => {
    const { s, onEvicted } = setup(['c1']);
    act(() => s.receive(RT_CHAT_EVICTED, { organizationId: 'other', channelId: 'c1' }));
    expect(onEvicted).not.toHaveBeenCalled();
  });

  it('on organization-wide eviction clears all cached history', () => {
    const { s, qc, onEvicted } = setup(['c1']);
    qc.setQueryData(ck.messages('o1', 'c1'), { pages: [], pageParams: [] });
    act(() => s.receive(RT_CHAT_EVICTED, { organizationId: 'o1', channelId: null }));
    expect(qc.getQueryData(ck.messages('o1', 'c1'))).toBeUndefined();
    expect(onEvicted).toHaveBeenCalledWith(null);
  });
});
