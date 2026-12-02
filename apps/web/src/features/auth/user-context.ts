import type { PublicUser } from '@worksync/shared';
import { createContext } from 'react';

/**
 * Holds the logged-in user for everything inside <RequireAuth>.
 * Screens read it through useUser(). Because RequireAuth stops providing it
 * (and unmounts its children) the moment the user logs out, no screen can ever
 * render in a "logged out" state.
 */
export const UserContext = createContext<PublicUser | null>(null);
