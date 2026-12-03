import { act, renderHook } from '@testing-library/react';
import {
  RT_FOCUS_TASK,
  RT_JOIN_PROJECT,
  RT_LEAVE_PROJECT,
  RT_PRESENCE,
  type PresenceUser,
} from '@worksync/shared';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { makeFakeSocket } from './fake-socket';
import { RealtimeContext, type RealtimeStatus } from './realtime-context';
import { useProjectPresence } from './use-project-presence';

const ann: PresenceUser = { id: 'u1', name: 'Ann', avatarUrl: null, taskId: null };

function setup(status: RealtimeStatus = 'live', projectId = 'p1', taskId: string | null = null) {
  const s = makeFakeSocket();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <RealtimeContext.Provider value={{ socket: s.socket, status }}>
      {children}
    </RealtimeContext.Provider>
  );
  const hook = renderHook(
    (props: { projectId: string; taskId: string | null }) =>
      useProjectPresence('org-1', props.projectId, props.taskId),
    { wrapper, initialProps: { projectId, taskId } },
  );
  return { s, ...hook };
}

describe('useProjectPresence', () => {
  it('joins the project once connected and lists who is there', () => {
    const { s, result } = setup();
    expect(s.emitted[0]).toEqual({
      event: RT_JOIN_PROJECT,
      payload: { organizationId: 'org-1', projectId: 'p1' },
    });
    act(() => s.receive(RT_PRESENCE, { projectId: 'p1', users: [ann] }));
    expect(result.current).toEqual([ann]);
  });

  it('does nothing while the connection is down', () => {
    const { s, result } = setup('offline');
    expect(s.emitted).toEqual([]);
    expect(result.current).toEqual([]);
  });

  it('ignores presence of a different project', () => {
    const { s, result } = setup();
    act(() => s.receive(RT_PRESENCE, { projectId: 'other', users: [ann] }));
    expect(result.current).toEqual([]);
  });

  it('announces the open task only after the join was accepted, and again when it changes', () => {
    const { s, rerender } = setup('live', 'p1', 't1');
    const events = s.emitted.map((e) => e.event);
    expect(events).toEqual([RT_JOIN_PROJECT, RT_FOCUS_TASK]);
    expect(s.emitted[1]!.payload).toEqual({ taskId: 't1' });
    rerender({ projectId: 'p1', taskId: null });
    expect(s.emitted.at(-1)).toEqual({ event: RT_FOCUS_TASK, payload: { taskId: null } });
  });

  it('does not announce a task when the server refused the join', () => {
    const s = makeFakeSocket();
    s.setAck({ ok: false, error: 'not_found' });
    renderHook(() => useProjectPresence('org-1', 'p1', 't1'), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <RealtimeContext.Provider value={{ socket: s.socket, status: 'live' }}>
          {children}
        </RealtimeContext.Provider>
      ),
    });
    expect(s.emitted.map((e) => e.event)).toEqual([RT_JOIN_PROJECT]);
  });

  it('forgets the old project when switching, and leaves when the screen closes', () => {
    const { s, result, rerender, unmount } = setup();
    act(() => s.receive(RT_PRESENCE, { projectId: 'p1', users: [ann] }));
    rerender({ projectId: 'p2', taskId: null });
    expect(result.current).toEqual([]); // p1's list must not be shown for p2
    expect(s.emitted.filter((e) => e.event === RT_JOIN_PROJECT).at(-1)!.payload).toMatchObject({
      projectId: 'p2',
    });
    unmount();
    expect(s.emitted.at(-1)!.event).toBe(RT_LEAVE_PROJECT);
  });
});
