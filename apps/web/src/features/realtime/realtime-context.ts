import { createContext, useContext } from 'react';
import type { Socket } from 'socket.io-client';

export type RealtimeStatus = 'connecting' | 'live' | 'offline';

export interface RealtimeValue {
  socket: Socket;
  status: RealtimeStatus;
}

export const RealtimeContext = createContext<RealtimeValue | null>(null);

/** The live connection of the current organization, or null outside an organization. */
export function useRealtime(): RealtimeValue | null {
  return useContext(RealtimeContext);
}
