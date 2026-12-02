import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface WorkspaceState {
  /** The organization the user last used, so we can reopen it after login. */
  lastOrgSlug: string | null;
  /** The workspace the user picked in each organization (by organization id). */
  workspaceByOrg: Record<string, string>;
  setLastOrg: (slug: string) => void;
  setWorkspace: (orgId: string, workspaceId: string) => void;
  clear: () => void;
}

/**
 * Small client-side memory kept in localStorage. It only stores ids and addresses
 * (nothing secret), and the server re-checks access to whatever it points at.
 */
export const useWorkspaceStore = create<WorkspaceState>()(
  persist(
    (set) => ({
      lastOrgSlug: null,
      workspaceByOrg: {},
      setLastOrg: (slug) => set({ lastOrgSlug: slug }),
      setWorkspace: (orgId, workspaceId) =>
        set((state) => ({ workspaceByOrg: { ...state.workspaceByOrg, [orgId]: workspaceId } })),
      clear: () => set({ lastOrgSlug: null, workspaceByOrg: {} }),
    }),
    { name: 'worksync-workspace' },
  ),
);
