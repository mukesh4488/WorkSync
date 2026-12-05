import { AiSummaryPanel } from '@/features/ai/ai-panels';
import { Permission, todayIso } from '@worksync/shared';
import { Pencil, Play, Flag, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { PageHeader } from '@/components/layout/page-header';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useOrg } from '@/features/organizations/org-context';
import { useCurrentWorkspace } from '@/features/organizations/use-current-workspace';
import { TaskSheet } from '@/features/projects/task-sheet';
import { ApiError } from '@/lib/api';
import { toastError } from '@/lib/toast-error';
import { CompleteSprintDialog } from './complete-sprint-dialog';
import { SprintBoard } from './sprint-board';
import { SprintFormDialog } from './sprint-form-dialog';
import { sprintTiming } from './sprint-logic';
import { SprintOverview, SprintReportView } from './sprint-overview';
import { dateRange, SprintStatusBadge } from './sprint-parts';
import { SprintPlanning } from './sprint-planning';
import { useSprint, useSprintMutations, useSprintReport, useSprintStats } from './use-sprints';

type View = 'overview' | 'board' | 'planning' | 'report';

export function SprintPage() {
  const { sprintId = '' } = useParams();
  const { org, basePath, can } = useOrg();
  const { workspaces } = useCurrentWorkspace(org.id);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { data: sprint, isPending, error } = useSprint(org.id, sprintId);
  const { start, remove } = useSprintMutations(org.id);
  const completed = sprint?.status === 'COMPLETED';
  const stats = useSprintStats(org.id, sprintId);
  const report = useSprintReport(org.id, sprintId, completed);
  const [editing, setEditing] = useState(false);
  const [confirmStart, setConfirmStart] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [completing, setCompleting] = useState(false);

  if (isPending) {
    return (
      <div className="space-y-4" aria-busy>
        <Skeleton className="h-10 w-1/3" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (!sprint) {
    const notFound = error instanceof ApiError && error.status === 404;
    return (
      <Card>
        <CardContent className="py-14 text-center">
          <p className="font-medium">
            {notFound ? 'Sprint not found' : 'Could not load the sprint'}
          </p>
          <p className="text-muted-foreground mt-1 text-sm">
            It may have been deleted, or you may not have access.
          </p>
          <Button asChild variant="outline" className="mt-4">
            <Link to={`${basePath}/sprints`}>Back to sprints</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  const canManage = can(Permission.SPRINT_MANAGE);
  const canWrite = can(Permission.CONTENT_WRITE);
  const defaultView: View =
    sprint.status === 'COMPLETED' ? 'report' : sprint.status === 'ACTIVE' ? 'board' : 'planning';
  const asked = params.get('view') as View | null;
  const allowed: View[] = completed ? ['report'] : ['overview', 'board', 'planning'];
  const view: View = asked && allowed.includes(asked) ? asked : defaultView;
  const setView = (v: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('view', v);
        return next;
      },
      { replace: true },
    );
  const taskId = params.get('task');
  const openTask = (id: string | null) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (id) next.set('task', id);
      else next.delete('task');
      return next;
    });
  const workspace = workspaces.find((w) => w.id === sprint.workspaceId);

  return (
    <>
      <PageHeader
        title={sprint.name}
        breadcrumbs={[{ label: 'Sprints', to: `${basePath}/sprints` }, { label: sprint.name }]}
        description={`${dateRange(sprint)} · ${sprintTiming(sprint, todayIso())}${workspace ? ` · ${workspace.name}` : ''}`}
        actions={
          canManage && sprint.status !== 'COMPLETED' ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" onClick={() => setEditing(true)}>
                <Pencil /> Edit
              </Button>
              {sprint.status === 'PLANNED' && (
                <>
                  <Button variant="outline" onClick={() => setConfirmDelete(true)}>
                    <Trash2 /> Delete
                  </Button>
                  <Button onClick={() => setConfirmStart(true)}>
                    <Play /> Start sprint
                  </Button>
                </>
              )}
              {sprint.status === 'ACTIVE' && (
                <Button onClick={() => setCompleting(true)}>
                  <Flag /> Complete sprint
                </Button>
              )}
            </div>
          ) : undefined
        }
      />
      <div className="-mt-5 mb-5">
        <SprintStatusBadge status={sprint.status} />
      </div>

      {completed ? (
        report.data && stats.data ? (
          <SprintReportView
            report={report.data}
            stats={stats.data}
            orgId={org.id}
            sprint={sprint}
          />
        ) : report.isError ? (
          <p className="text-sm">Could not load the report.</p>
        ) : (
          <Skeleton className="h-64 w-full" />
        )
      ) : (
        <>
          <Tabs value={view} onValueChange={setView} className="mb-5">
            <TabsList>
              <TabsTrigger value="board">Board</TabsTrigger>
              <TabsTrigger value="planning">Planning</TabsTrigger>
              <TabsTrigger value="overview">Overview</TabsTrigger>
            </TabsList>
          </Tabs>
          {view === 'board' && (
            <SprintBoard
              orgId={org.id}
              sprintId={sprint.id}
              canWrite={canWrite}
              onOpen={openTask}
            />
          )}
          {view === 'planning' && (
            <SprintPlanning
              orgId={org.id}
              sprint={sprint}
              canManage={canManage}
              onOpen={openTask}
            />
          )}
          {view === 'overview' && (
            <div className="space-y-6">
              <AiSummaryPanel key={sprint.id} kind="sprint" id={sprint.id} />
              <SprintOverview orgId={org.id} sprint={sprint} />
            </div>
          )}
        </>
      )}

      <TaskSheet taskId={taskId} onOpen={openTask} />

      {editing && workspace && (
        <SprintFormDialog
          open
          onOpenChange={setEditing}
          orgId={org.id}
          workspaceId={sprint.workspaceId}
          workspaceName={workspace.name}
          sprint={sprint}
        />
      )}
      <ConfirmDialog
        open={confirmStart}
        onOpenChange={setConfirmStart}
        title={`Start “${sprint.name}”?`}
        description="Only one sprint can be active in a workspace at a time. You can still add or remove tasks while it runs."
        confirmLabel="Start sprint"
        pending={start.isPending}
        onConfirm={() =>
          start.mutate(sprint.id, {
            onSuccess: () => {
              toast.success('Sprint started');
              setConfirmStart(false);
              setView('board');
            },
            onError: (e) => {
              setConfirmStart(false);
              toastError(e);
            },
          })
        }
      />
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete “${sprint.name}”?`}
        description="The sprint and its planning history are removed. Its tasks are not deleted; they return to the backlog."
        confirmLabel="Delete sprint"
        destructive
        pending={remove.isPending}
        onConfirm={() =>
          remove.mutate(sprint.id, {
            onSuccess: () => {
              toast.success('Sprint deleted');
              void navigate(`${basePath}/sprints`);
            },
            onError: toastError,
          })
        }
      />
      <CompleteSprintDialog
        open={completing}
        onOpenChange={setCompleting}
        orgId={org.id}
        sprint={sprint}
        unfinished={stats.data?.remaining ?? 0}
        onDone={() => setView('report')}
      />
    </>
  );
}
