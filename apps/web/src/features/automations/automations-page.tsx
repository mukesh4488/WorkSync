import { Permission, type WorkflowDto } from '@worksync/shared';
import { Archive, History, Loader2, Pencil, Plus, Power, PowerOff, Workflow } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { PageHeader } from '@/components/layout/page-header';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { useMembers, useWorkspaces } from '@/features/organizations/use-organizations';
import { relativeTime } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import { describeTrigger } from './automation-meta';
import { LoadError, Pick, WorkflowStateBadge } from './automation-parts';
import { useProjects } from '@/features/projects/use-projects';
import { useWorkflowList, useWorkflowMutations } from './use-automations';

type StateFilter = 'active' | 'on' | 'off' | 'archived';
const STATE_OPTIONS: { value: StateFilter; label: string }[] = [
  { value: 'active', label: 'All (not archived)' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
  { value: 'archived', label: 'Archived' },
];
const ALL = '__all__';

function WorkflowRow({
  workflow,
  scopeText,
  canManage,
  triggerText,
}: {
  workflow: WorkflowDto;
  scopeText: string;
  triggerText: string;
  canManage: boolean;
}) {
  const { org, basePath } = useOrg();
  const { setEnabled, archive } = useWorkflowMutations(org.id);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const archived = Boolean(workflow.archivedAt);
  const toggle = () =>
    setEnabled.mutate(
      { id: workflow.id, enabled: !workflow.enabled },
      {
        onSuccess: () =>
          toast.success(workflow.enabled ? 'Workflow turned off' : 'Workflow turned on'),
        onError: toastError,
      },
    );

  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <Workflow className="text-muted-foreground size-4" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <Link to={`${basePath}/automations/${workflow.id}`} className="truncate hover:underline">
            {workflow.name}
          </Link>
          <WorkflowStateBadge workflow={workflow} />
        </p>
        <p className="text-muted-foreground truncate text-xs">
          {scopeText} · When: {triggerText} · {workflow.actions.length}{' '}
          {workflow.actions.length === 1 ? 'action' : 'actions'} · updated{' '}
          {relativeTime(workflow.updatedAt)}
        </p>
      </div>
      <Button asChild size="sm" variant="ghost">
        <Link to={`${basePath}/automations/${workflow.id}/history`}>
          <History /> History
        </Link>
      </Button>
      <Button asChild size="sm" variant="ghost">
        <Link
          to={`${basePath}/automations/${workflow.id}`}
          aria-label={`${canManage && !archived ? 'Edit' : 'View'} ${workflow.name}`}
        >
          <Pencil /> {canManage && !archived ? 'Edit' : 'View'}
        </Link>
      </Button>
      {canManage && !archived && (
        <>
          <Button
            size="sm"
            variant="outline"
            onClick={toggle}
            disabled={setEnabled.isPending}
            aria-label={`${workflow.enabled ? 'Turn off' : 'Turn on'} ${workflow.name}`}
          >
            {setEnabled.isPending ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : workflow.enabled ? (
              <PowerOff />
            ) : (
              <Power />
            )}
            {workflow.enabled ? 'Turn off' : 'Turn on'}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Archive ${workflow.name}`}
            onClick={() => setConfirmArchive(true)}
          >
            <Archive /> Archive
          </Button>
          <ConfirmDialog
            open={confirmArchive}
            onOpenChange={setConfirmArchive}
            title={`Archive “${workflow.name}”?`}
            description="An archived workflow stops running and can no longer be changed or turned on again. Its history stays available."
            confirmLabel="Archive workflow"
            destructive
            pending={archive.isPending}
            onConfirm={() =>
              archive.mutate(workflow.id, {
                onSuccess: () => {
                  setConfirmArchive(false);
                  toast.success('Workflow archived');
                },
                onError: toastError,
              })
            }
          />
        </>
      )}
    </li>
  );
}

export function AutomationsPage() {
  const { org, can, basePath } = useOrg();
  const canManage = can(Permission.WORKFLOW_MANAGE);
  const [workspaceId, setWorkspaceId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [state, setState] = useState<StateFilter>('active');

  const { data: workspaces = [] } = useWorkspaces(org.id);
  const { data: members = [] } = useMembers(org.id);
  const { data: projects = [] } = useProjects(org.id, { includeArchived: true });
  const list = useWorkflowList(org.id, {
    workspaceId: workspaceId || undefined,
    projectId: projectId || undefined,
    enabled: state === 'on' ? 'true' : state === 'off' ? 'false' : undefined,
    archived: state === 'archived' ? 'true' : 'false',
  });
  const workflows = list.data?.pages.flatMap((p) => p.workflows) ?? [];

  const workspaceName = (id: string) => workspaces.find((w) => w.id === id)?.name ?? 'Workspace';
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name;
  const names = {
    person: (id: string) => members.find((m) => m.userId === id)?.name ?? 'a person',
    label: () => 'a label',
  };
  const filtered = workspaceId !== '' || projectId !== '' || state !== 'active';

  return (
    <>
      <PageHeader
        title="Automations"
        description="When something happens to a task, do something about it. Workflows run in the background and are logged."
        actions={
          canManage && (
            <Button asChild>
              <Link to={`${basePath}/automations/new`}>
                <Plus /> New workflow
              </Link>
            </Button>
          )
        }
      />
      {!canManage && (
        <p className="text-muted-foreground mb-4 text-sm">
          You can look at workflows and their history. Only Owners and Admins can change them.
        </p>
      )}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Pick
          className="w-52"
          label="Filter by workspace"
          value={workspaceId || ALL}
          onChange={(v) => {
            setWorkspaceId(v === ALL ? '' : v);
            setProjectId('');
          }}
          options={[
            { value: ALL, label: 'All workspaces' },
            ...workspaces.map((w) => ({ value: w.id, label: w.name })),
          ]}
        />
        {workspaceId && (
          <Pick
            className="w-52"
            label="Filter by project"
            value={projectId || ALL}
            onChange={(v) => setProjectId(v === ALL ? '' : v)}
            options={[
              { value: ALL, label: 'All projects' },
              ...projects
                .filter((p) => p.workspaceId === workspaceId && !p.archivedAt)
                .map((p) => ({ value: p.id, label: p.name })),
            ]}
          />
        )}
        <Pick
          className="w-52"
          label="Filter by state"
          value={state}
          onChange={(v) => setState(v as StateFilter)}
          options={STATE_OPTIONS}
        />
      </div>

      <Card>
        <CardContent className="pt-2">
          {list.isPending ? (
            <div className="space-y-3 py-4" aria-label="Loading workflows">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : list.isError ? (
            <div className="py-4">
              <LoadError what="the workflows" />
              <Button variant="outline" size="sm" className="mt-2" onClick={() => list.refetch()}>
                Try again
              </Button>
            </div>
          ) : workflows.length === 0 ? (
            <div className="py-10 text-center">
              <p className="font-medium">
                {filtered ? 'No workflows match these filters' : 'No workflows yet'}
              </p>
              <p className="text-muted-foreground mt-1 text-sm">
                {filtered
                  ? 'Try a different filter.'
                  : canManage
                    ? 'Create one to automate a repetitive step.'
                    : 'An Owner or Admin can create the first one.'}
              </p>
            </div>
          ) : (
            <ul className="divide-y" aria-label="Workflows">
              {workflows.map((w) => (
                <WorkflowRow
                  key={w.id}
                  workflow={w}
                  canManage={canManage}
                  triggerText={describeTrigger(w.trigger, names)}
                  scopeText={
                    w.projectId
                      ? `${workspaceName(w.workspaceId)} › ${projectName(w.projectId) ?? 'one project'}`
                      : `${workspaceName(w.workspaceId)} › all projects`
                  }
                />
              ))}
            </ul>
          )}
          {list.hasNextPage && (
            <div className="border-t py-3 text-center">
              <Button
                variant="outline"
                size="sm"
                onClick={() => list.fetchNextPage()}
                disabled={list.isFetchingNextPage}
              >
                {list.isFetchingNextPage && <Loader2 className="animate-spin" aria-hidden />} Load
                more
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </>
  );
}
