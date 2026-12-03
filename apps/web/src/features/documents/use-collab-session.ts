import { useEffect, useSyncExternalStore } from 'react';
import { INITIAL_STATE, registry, type CollabSession, type SessionState } from './collab-session';

const noSubscribe = () => () => undefined;

/** Opens (and later closes) the live connection to a document. `session` is undefined for a moment at first. */
export function useCollabSession(
  orgId: string,
  docId: string,
): { session: CollabSession | undefined; state: SessionState } {
  useEffect(() => {
    registry.acquire(orgId, docId);
    return () => registry.release(orgId, docId);
  }, [orgId, docId]);

  const session = useSyncExternalStore(registry.subscribe, () => registry.get(orgId, docId));
  const state = useSyncExternalStore(
    session ? session.subscribe : noSubscribe,
    session ? session.getState : () => INITIAL_STATE,
  );
  return { session, state };
}
