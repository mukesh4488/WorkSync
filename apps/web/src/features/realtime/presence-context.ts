import type { PresenceUser } from '@worksync/shared';
import { createContext, useContext } from 'react';

/** Everyone else currently looking at this project (never includes the signed-in person). */
export const PresenceContext = createContext<PresenceUser[]>([]);
export const useOthersHere = () => useContext(PresenceContext);
