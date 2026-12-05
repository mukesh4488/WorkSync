import { useQueryClient } from '@tanstack/react-query';
import {
  RT_JOIN_ORG,
  RT_ORG_CHANGED,
  RT_EVICTED,
  RT_NOTIFICATION,
  type NotificationCreatedEvent,
  type OrgChangedEvent,
  type RealtimeAck,
} from '@worksync/shared';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { nk } from '@/features/notifications/use-notifications';
import { orgKeys } from '@/features/organizations/use-organizations';
import { refreshOrg } from '@/features/projects/use-projects';
import { refreshSession } from '@/lib/api';
import { createSocket } from './create-socket';
import { RealtimeContext, type RealtimeStatus, type RealtimeValue } from './realtime-context';

/** Several changes in a row (a drag, an upload) become ONE refresh. */
const REFRESH_DELAY_MS = 250;

/**
 * Keeps one live connection to the API while an organization is open. When anyone changes
 * something, the server sends a tiny "something changed" hint (ids only). We then re-read the
 * affected screens through the normal REST API, which checks permissions as always, so a hint can
 * never show data the user may not see.
 */
export function RealtimeProvider({ orgId, children }: { orgId: string; children: ReactNode }) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<RealtimeStatus>('connecting');
  const [socket] = useState(createSocket); // one connection per organization (the layout re-keys us)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let connectedBefore = false;
    let refreshing = false;

    const scheduleRefresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void refreshOrg(queryClient, orgId), REFRESH_DELAY_MS);
    };

    const onConnect = () => {
      socket.emit(RT_JOIN_ORG, { organizationId: orgId }, (ack: RealtimeAck) => {
        setStatus(ack?.ok ? 'live' : 'offline');
      });
      // We may have missed changes while disconnected: catch up.
      if (connectedBefore) scheduleRefresh();
      connectedBefore = true;
    };
    const onDisconnect = (reason: string) => {
      setStatus('offline');
      // The server closed the connection on purpose (signed out, password changed). Refreshing the
      // session either gives a new one (then reconnect) or ends the session and shows the login page.
      if (reason === 'io server disconnect') reauthenticate();
    };
    const onConnectError = (error: Error) => {
      setStatus('offline');
      if (error.message === 'unauthorized') reauthenticate();
    };
    // The access token lasts 15 minutes; refresh it, then connect again (once at a time).
    const reauthenticate = () => {
      if (refreshing) return;
      refreshing = true;
      void refreshSession()
        .then((ok) => ok && socket.connect())
        .finally(() => {
          refreshing = false;
        });
    };
    const onChanged = (event: OrgChangedEvent) => {
      if (event.organizationId === orgId) scheduleRefresh();
    };
    // A new notification is waiting for this person. It is only a hint: ask the server again.
    const onNotification = (event: NotificationCreatedEvent) => {
      if (event.organizationId === orgId) {
        void queryClient.invalidateQueries({ queryKey: nk.all(orgId) });
      }
    };
    const onEvicted = () => {
      // We are no longer a member (removed, or the organization was deleted): re-check the list.
      void queryClient.invalidateQueries({ queryKey: orgKeys.all });
    };

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onConnectError);
    socket.on(RT_ORG_CHANGED, onChanged);
    socket.on(RT_NOTIFICATION, onNotification);
    socket.on(RT_EVICTED, onEvicted);
    socket.connect();

    return () => {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.off(RT_ORG_CHANGED, onChanged);
      socket.off(RT_NOTIFICATION, onNotification);
      socket.off(RT_EVICTED, onEvicted);
      socket.disconnect();
    };
  }, [socket, orgId, queryClient]);

  const value = useMemo<RealtimeValue>(() => ({ socket, status }), [socket, status]);
  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}
