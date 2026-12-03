import { Permission } from '@worksync/shared';
import { Archive, Loader2, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, NavLink, Outlet, useParams } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useUser } from '@/features/auth/use-auth';
import { useOrg } from '@/features/organizations/org-context';
import { PresenceContext } from '@/features/realtime/presence-context';
import { LiveStatus, PresenceAvatars } from '@/features/realtime/presence-ui';
import { useRealtime } from '@/features/realtime/realtime-context';
import { useProjectPresence } from '@/features/realtime/use-project-presence';
import { ApiError } from '@/lib/api';
import { PROJECT_STATUS_LABELS } from '@/lib/task-meta';
import { cn } from '@/lib/utils';
import { CreateTaskDialog } from './create-task-dialog';
import { ProjectContext, type ProjectContextValue } from './project-context';
import { TaskSheet } from './task-sheet';
import { useProject } from './use-projects';
import { useTaskFilters } from './use-task-filters';

const tabClass = ({ isActive }: { isActive: boolean }) =>
  cn(
    'border-b-2 px-3 py-2 text-sm font-medium whitespace-nowrap transition-colors',
    isActive
      ? 'border-primary text-foreground'
      : 'text-muted-foreground hover:text-foreground border-transparent',
  );

/** Frame for one project: header, tabs (Overview / Board / List / Calendar / Activity / Settings). */
export function ProjectLayout() {
  const { projectId = '' } = useParams();
  const { org, basePath, can } = useOrg();
  const { data: project, isPending, error } = useProject(org.id, projectId);
  const { taskId, openTask } = useTaskFilters();
  const [creating, setCreating] = useState(false);
  const me = useUser();
  const realtime = useRealtime();
  const everyoneHere = useProjectPresence(org.id, projectId, taskId);
  const othersHere = useMemo(
    () => everyoneHere.filter((u) => u.id !== me.id),
    [everyoneHere, me.id],
  );

  const value: ProjectContextValue | null = useMemo(
    () =>
      project
        ? {
            project,
            canWrite: can(Permission.CONTENT_WRITE) && !project.archivedAt,
            canManage: can(Permission.PROJECT_MANAGE),
          }
        : null,
    [project, can],
  );

  if (isPending) {
    return (
      <div className="flex justify-center py-20" role="status">
        <Loader2 className="text-muted-foreground size-6 animate-spin" aria-hidden />
        <span className="sr-only">Loading project…</span>
      </div>
    );
  }
  if (!value || !project) {
    const notFound = error instanceof ApiError && (error.status === 404 || error.status === 400);
    return (
      <div className="py-20 text-center">
        <h1 className="text-xl font-semibold">
          {notFound ? 'Project not found' : 'Could not load the project'}
        </h1>
        <p className="text-muted-foreground mt-1 text-sm">
          It may not exist, or you may not have access to it.
        </p>
        <Button asChild className="mt-4">
          <Link to={`${basePath}/projects`}>Back to projects</Link>
        </Button>
      </div>
    );
  }

  const base = `${basePath}/projects/${project.id}`;
  return (
    <ProjectContext.Provider value={value}>
      <PresenceContext.Provider value={othersHere}>
        <PageHeader
          title={project.name}
          breadcrumbs={[{ label: 'Projects', to: `${basePath}/projects` }, { label: project.key }]}
          description={project.description ?? undefined}
          actions={
            <>
              <PresenceAvatars users={othersHere} />
              {realtime && <LiveStatus status={realtime.status} />}
              <Badge variant="secondary">{project.key}</Badge>
              <Badge variant="outline">{PROJECT_STATUS_LABELS[project.status]}</Badge>
              {value.canWrite && (
                <Button onClick={() => setCreating(true)}>
                  <Plus /> New task
                </Button>
              )}
            </>
          }
        />
        {project.archivedAt && (
          <div
            role="status"
            className="mb-4 flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-900"
          >
            <Archive className="size-4 shrink-0" aria-hidden />
            This project is archived and read-only.
            {value.canManage && <> Restore it in Settings to make changes.</>}
          </div>
        )}

        <nav aria-label="Project views" className="mb-5 flex gap-1 overflow-x-auto border-b">
          <NavLink to={`${base}/overview`} className={tabClass}>
            Overview
          </NavLink>
          <NavLink to={`${base}/board`} className={tabClass}>
            Board
          </NavLink>
          <NavLink to={`${base}/list`} className={tabClass}>
            List
          </NavLink>
          <NavLink to={`${base}/calendar`} className={tabClass}>
            Calendar
          </NavLink>
          <NavLink to={`${base}/activity`} className={tabClass}>
            Activity
          </NavLink>
          <NavLink to={`${base}/settings`} className={tabClass}>
            Settings
          </NavLink>
        </nav>

        <Outlet />

        <TaskSheet taskId={taskId} onOpen={openTask} />
        <CreateTaskDialog
          open={creating}
          onOpenChange={setCreating}
          projectId={project.id}
          onCreated={(id) => openTask(id)}
        />
      </PresenceContext.Provider>
    </ProjectContext.Provider>
  );
}
