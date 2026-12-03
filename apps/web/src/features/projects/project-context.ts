import type { ProjectDto } from '@worksync/shared';
import { createContext, useContext } from 'react';

export interface ProjectContextValue {
  project: ProjectDto;
  /** True when the user may create/edit tasks here (write permission and the project is not archived). */
  canWrite: boolean;
  /** True when the user may manage the project itself (edit, labels, members, archive). */
  canManage: boolean;
}

export const ProjectContext = createContext<ProjectContextValue | null>(null);

export function useProjectCtx(): ProjectContextValue {
  const value = useContext(ProjectContext);
  if (!value) throw new Error('useProjectCtx must be used inside <ProjectLayout>');
  return value;
}
