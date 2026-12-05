import { WORKFLOW_EXECUTION_STATUSES, type WorkflowExecutionStatus } from '@worksync/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { relativeTime } from '@/lib/task-meta';
import { EVENT_LABELS, EXECUTION_STATUS_LABELS, durationText } from './automation-meta';
import { ExecutionStatusBadge, LoadError, Pick } from './automation-parts';
import { useExecutionList, useWorkflow } from './use-automations';

const ALL = '__all__';

/** One workflow's runs, newest first, with a status filter and "Load more". */
export function HistoryPage() {
  const { workflowId = '' } = useParams();
  const { org, basePath } = useOrg();
  const [status, setStatus] = useState<WorkflowExecutionStatus | ''>('');
  const workflow = useWorkflow(org.id, workflowId);
  const list = useExecutionList(org.id, workflowId, status || undefined);
  const executions = list.data?.pages.flatMap((p) => p.executions) ?? [];
  const name = workflow.data?.name ?? 'Workflow';

  return (
    <>
      <PageHeader
        title={`History: ${name}`}
        description="Every run of this workflow, newest first. Runs are kept even after a workflow is archived."
        breadcrumbs={[
          { label: 'Automations', to: `${basePath}/automations` },
          { label: name, to: `${basePath}/automations/${workflowId}` },
          { label: 'History' },
        ]}
      />
      <div className="mb-4">
        <Pick
          className="w-56"
          label="Filter by status"
          value={status || ALL}
          onChange={(v) => setStatus(v === ALL ? '' : (v as WorkflowExecutionStatus))}
          options={[
            { value: ALL, label: 'All statuses' },
            ...WORKFLOW_EXECUTION_STATUSES.map((s) => ({
              value: s,
              label: EXECUTION_STATUS_LABELS[s],
            })),
          ]}
        />
      </div>
      <Card>
        <CardContent className="pt-2">
          {list.isPending ? (
            <div className="space-y-3 py-4" aria-label="Loading history">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : list.isError ? (
            <div className="py-4">
              <LoadError what="the history" />
              <Button variant="outline" size="sm" className="mt-2" onClick={() => list.refetch()}>
                Try again
              </Button>
            </div>
          ) : executions.length === 0 ? (
            <div className="py-10 text-center">
              <p className="font-medium">
                {status ? 'No runs with this status' : 'This workflow has not run yet'}
              </p>
              <p className="text-muted-foreground mt-1 text-sm">
                {status
                  ? 'Try another status.'
                  : 'Runs appear here as soon as a matching event happens.'}
              </p>
            </div>
          ) : (
            <ul className="divide-y" aria-label="Runs">
              {executions.map((e) => {
                const took = durationText(e.startedAt, e.finishedAt);
                return (
                  <li key={e.id} className="flex flex-wrap items-center gap-3 py-3">
                    <ExecutionStatusBadge status={e.status} />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium">
                        <Link
                          to={`${basePath}/automations/${workflowId}/history/${e.id}`}
                          className="hover:underline"
                        >
                          {EVENT_LABELS[e.eventType] ?? e.eventType}
                        </Link>
                        <span className="text-muted-foreground font-normal">
                          {' '}
                          · {e.workflowName} v{e.workflowVersion}
                        </span>
                      </p>
                      <p className="text-muted-foreground text-xs">
                        <time dateTime={e.createdAt} title={new Date(e.createdAt).toLocaleString()}>
                          {relativeTime(e.createdAt)}
                        </time>
                        {e.startedAt ? ' · started' : ' · not started yet'}
                        {e.finishedAt ? ` · finished${took ? ` after ${took}` : ''}` : ''}
                        {e.attempts > 1 ? ` · ${e.attempts} attempts` : ''}
                        {e.depth > 0 ? ` · caused by another workflow (level ${e.depth})` : ''}
                      </p>
                      {e.error && (
                        <p className="text-destructive mt-0.5 text-xs">Reason: {e.error}</p>
                      )}
                    </div>
                    <Button asChild size="sm" variant="ghost">
                      <Link
                        to={`${basePath}/automations/${workflowId}/history/${e.id}`}
                        aria-label={`Open run from ${new Date(e.createdAt).toLocaleString()}`}
                      >
                        Details
                      </Link>
                    </Button>
                  </li>
                );
              })}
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
