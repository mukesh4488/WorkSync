import {
  Permission,
  parseWorkflowDefinition,
  type WorkflowAction,
  type WorkflowCondition,
  type WorkflowExecutionDetailDto,
  type WorkflowExecutionLogDto,
  type WorkflowTrigger,
} from '@worksync/shared';
import { Loader2, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { PageHeader } from '@/components/layout/page-header';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { useMembers } from '@/features/organizations/use-organizations';
import { relativeTime } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import {
  EVENT_LABELS,
  describeAction,
  describeCondition,
  describeTrigger,
  durationText,
  type NameLookup,
} from './automation-meta';
import {
  ExecutionStatusBadge,
  LoadError,
  StepStatusLabel,
  type StepState,
} from './automation-parts';
import { useExecution, useScopeLabels, useWorkflow, useWorkflowMutations } from './use-automations';

/** The state of one step of a run, from its log lines and the run's own status. */
export function stepState(
  stepIndex: number,
  logs: WorkflowExecutionLogDto[],
  detail: Pick<WorkflowExecutionDetailDto['execution'], 'status' | 'nextStep'>,
): StepState {
  const mine = logs.filter((l) => l.stepIndex === stepIndex);
  if (mine.some((l) => l.status === 'SUCCEEDED')) return 'SUCCEEDED';
  const last = mine[mine.length - 1];
  if (last) return last.status;
  // No log line yet: waiting its turn while the run is still going, otherwise it never ran.
  return detail.status === 'QUEUED' || detail.status === 'RUNNING' ? 'PENDING' : 'NOT_RUN';
}

export function ExecutionView({
  detail,
  names,
  canRetry,
  onRetry,
  retrying,
  basePath,
  workflowId,
}: {
  detail: WorkflowExecutionDetailDto;
  names: NameLookup;
  canRetry: boolean;
  onRetry: () => void;
  retrying: boolean;
  basePath: string;
  workflowId: string;
}) {
  const { execution: ex, logs } = detail;
  const [confirm, setConfirm] = useState(false);
  const { trigger, conditions, actions: rawActions } = detail.definition;
  const parsed = parseWorkflowDefinition(detail.definition.schemaVersion, {
    trigger,
    conditions,
    actions: rawActions,
  });
  const def = parsed.ok ? parsed.definition : null;
  const actions = def?.actions ?? (detail.definition.actions as WorkflowAction[]) ?? [];
  const showRetry = canRetry && ex.status === 'FAILED' && detail.retryable;
  const took = durationText(ex.startedAt, ex.finishedAt);

  return (
    <div className="max-w-3xl space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            {EVENT_LABELS[ex.eventType] ?? ex.eventType}
            <ExecutionStatusBadge status={ex.status} />
          </CardTitle>
          <CardDescription>
            {ex.workflowName} (version {ex.workflowVersion})
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {ex.error && (
            <p role="alert" className="text-destructive">
              <span className="font-medium">
                {ex.status === 'SKIPPED' ? 'Why it was skipped: ' : 'Why it failed: '}
              </span>
              {ex.error}
            </p>
          )}
          <dl className="grid grid-cols-[8rem_1fr] gap-y-1">
            <dt className="text-muted-foreground">Created</dt>
            <dd>{new Date(ex.createdAt).toLocaleString()}</dd>
            <dt className="text-muted-foreground">Started</dt>
            <dd>{ex.startedAt ? new Date(ex.startedAt).toLocaleString() : 'Not started yet'}</dd>
            <dt className="text-muted-foreground">Finished</dt>
            <dd>
              {ex.finishedAt
                ? `${new Date(ex.finishedAt).toLocaleString()}${took ? ` (took ${took})` : ''}`
                : 'Not finished'}
            </dd>
            <dt className="text-muted-foreground">Attempts</dt>
            <dd>{ex.attempts}</dd>
            {ex.depth > 0 && (
              <>
                <dt className="text-muted-foreground">Chain</dt>
                <dd>Caused by another workflow (level {ex.depth})</dd>
              </>
            )}
            {ex.projectId && (
              <>
                <dt className="text-muted-foreground">Task</dt>
                <dd>
                  <Link className="underline" to={`${basePath}/projects/${ex.projectId}`}>
                    Open the project
                  </Link>
                </dd>
              </>
            )}
          </dl>
          {showRetry && (
            <div className="pt-1">
              <Button onClick={() => setConfirm(true)} disabled={retrying}>
                {retrying ? <Loader2 className="animate-spin" aria-hidden /> : <RotateCcw />} Retry
                from step {ex.nextStep + 1}
              </Button>
              <ConfirmDialog
                open={confirm}
                onOpenChange={setConfirm}
                title="Retry this run?"
                description={`The run goes back in the queue and continues at step ${ex.nextStep + 1}. Steps that already succeeded are not run again.`}
                confirmLabel="Retry run"
                pending={retrying}
                onConfirm={() => {
                  onRetry();
                  setConfirm(false);
                }}
              />
            </div>
          )}
          {ex.status === 'FAILED' && !detail.retryable && (
            <p className="text-muted-foreground text-xs">
              This run cannot be retried because its workflow is switched off or archived.
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Steps</CardTitle>
          <CardDescription>
            {ex.status === 'QUEUED' || ex.status === 'RUNNING'
              ? 'This run has not finished yet.'
              : 'What happened to each step.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {actions.length === 0 ? (
            <p className="text-muted-foreground text-sm">No steps were saved with this run.</p>
          ) : (
            <ol className="space-y-3" aria-label="Steps">
              {actions.map((a, i) => {
                const state = stepState(i, logs, ex);
                const lines = logs.filter((l) => l.stepIndex === i);
                return (
                  <li key={i} className="rounded-md border p-3" data-step-state={state}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">
                        Step {i + 1}: {describeAction(a, names)}
                      </span>
                      <StepStatusLabel state={state} />
                    </div>
                    {lines.length > 0 && (
                      <ul className="text-muted-foreground mt-2 space-y-1 text-xs">
                        {lines.map((l) => (
                          <li key={l.id}>
                            Attempt {l.attempt} · {l.status.toLowerCase()} ·{' '}
                            {relativeTime(l.createdAt)}
                            {l.outcome && 'changed' in l.outcome && (
                              <> · {l.outcome.changed ? 'changed the task' : 'nothing to change'}</>
                            )}
                            {l.error && <span className="text-destructive"> · {l.error}</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Saved definition</CardTitle>
          <CardDescription>
            The rules exactly as this run used them. Later edits do not change it.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          {def ? (
            <>
              <p>
                <span className="font-medium">When:</span>{' '}
                {describeTrigger(def.trigger as WorkflowTrigger, names)}
              </p>
              <div>
                <p className="font-medium">Only if</p>
                {def.conditions.length === 0 ? (
                  <p className="text-muted-foreground">No conditions.</p>
                ) : (
                  <ul className="list-disc pl-5">
                    {(def.conditions as WorkflowCondition[]).map((c, i) => (
                      <li key={i}>{describeCondition(c, names)}</li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <p className="font-medium">Then</p>
                <ol className="list-decimal pl-5">
                  {def.actions.map((a, i) => (
                    <li key={i}>{describeAction(a, names)}</li>
                  ))}
                </ol>
              </div>
            </>
          ) : (
            <p className="text-muted-foreground">
              This saved definition cannot be shown in the current format.
            </p>
          )}
          <p className="text-muted-foreground text-xs">
            <Link className="underline" to={`${basePath}/automations/${workflowId}/history`}>
              Back to the history
            </Link>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

export function ExecutionPage() {
  const { workflowId = '', executionId = '' } = useParams();
  const { org, can, basePath } = useOrg();
  const detail = useExecution(org.id, workflowId, executionId);
  const workflow = useWorkflow(org.id, workflowId);
  const { data: members = [] } = useMembers(org.id);
  const scope = useScopeLabels(
    org.id,
    workflow.data?.workspaceId ?? '',
    workflow.data?.projectId ?? null,
  );
  const { retry } = useWorkflowMutations(org.id);
  const names: NameLookup = {
    person: (id) => members.find((m) => m.userId === id)?.name ?? 'a person who is no longer here',
    label: (id) => scope.labels.find((l) => l.id === id)?.name ?? 'a label that was removed',
  };

  return (
    <>
      <PageHeader
        title="Run details"
        breadcrumbs={[
          { label: 'Automations', to: `${basePath}/automations` },
          { label: workflow.data?.name ?? 'Workflow', to: `${basePath}/automations/${workflowId}` },
          { label: 'History', to: `${basePath}/automations/${workflowId}/history` },
          { label: 'Run' },
        ]}
      />
      {detail.isPending ? (
        <div className="max-w-3xl space-y-4" aria-label="Loading run">
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : detail.isError || !detail.data ? (
        <LoadError what="this run" />
      ) : (
        <ExecutionView
          detail={detail.data}
          names={names}
          basePath={basePath}
          workflowId={workflowId}
          canRetry={can(Permission.WORKFLOW_MANAGE)}
          retrying={retry.isPending}
          onRetry={() =>
            retry.mutate(
              { id: workflowId, executionId },
              {
                onSuccess: () => toast.success('The run was queued again'),
                onError: toastError,
              },
            )
          }
        />
      )}
    </>
  );
}
