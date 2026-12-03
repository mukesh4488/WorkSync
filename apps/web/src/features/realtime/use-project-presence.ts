import {
  RT_FOCUS_TASK,
  RT_JOIN_PROJECT,
  RT_LEAVE_PROJECT,
  RT_PRESENCE,
  type PresenceEvent,
  type PresenceUser,
  type RealtimeAck,
} from '@worksync/shared';
import { useEffect, useState } from 'react';
import { useRealtime } from './realtime-context';

/**
 * Tells the server which project (and task) this person is looking at, and returns everyone
 * currently looking at the same project (including this person; callers filter themselves out).
 */
export function useProjectPresence(
  orgId: string,
  projectId: string,
  taskId: string | null,
): PresenceUser[] {
  const realtime = useRealtime();
  const socket = realtime?.socket;
  const live = realtime?.status === 'live';
  const [snapshot, setSnapshot] = useState<PresenceEvent | null>(null);
  // Counts successful joins; the task can only be announced after the server accepted the join.
  const [joins, setJoins] = useState(0);

  useEffect(() => {
    if (!socket || !live) return;
    const onPresence = (event: PresenceEvent) => {
      if (event.projectId === projectId) setSnapshot(event);
    };
    socket.on(RT_PRESENCE, onPresence);
    socket.emit(RT_JOIN_PROJECT, { organizationId: orgId, projectId }, (ack: RealtimeAck) => {
      if (ack?.ok) setJoins((n) => n + 1);
    });
    return () => {
      socket.off(RT_PRESENCE, onPresence);
      socket.emit(RT_LEAVE_PROJECT);
    };
  }, [socket, live, orgId, projectId]);

  useEffect(() => {
    if (!socket || !live || joins === 0) return;
    socket.emit(RT_FOCUS_TASK, { taskId });
  }, [socket, live, joins, taskId]);

  return snapshot?.projectId === projectId ? snapshot.users : [];
}
