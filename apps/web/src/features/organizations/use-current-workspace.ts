import { useWorkspaceStore } from './workspace-store';
import { useWorkspaces } from './use-organizations';

/**
 * The workspace the user is working in. It is the one they last picked, or the
 * first one if that no longer exists (for example it was deleted).
 */
export function useCurrentWorkspace(orgId: string) {
  const { data: workspaces } = useWorkspaces(orgId);
  const selectedId = useWorkspaceStore((s) => s.workspaceByOrg[orgId]);
  const setWorkspace = useWorkspaceStore((s) => s.setWorkspace);

  const current = workspaces?.find((w) => w.id === selectedId) ?? workspaces?.[0];
  return {
    workspaces: workspaces ?? [],
    current,
    select: (workspaceId: string) => setWorkspace(orgId, workspaceId),
  };
}
