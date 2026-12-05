import { useParams } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { LoadError } from './automation-parts';
import { useWorkflow } from './use-automations';
import { WorkflowBuilder } from './workflow-builder';

export function NewWorkflowPage() {
  return <WorkflowBuilder />;
}

export function EditWorkflowPage() {
  const { workflowId } = useParams();
  const { org, basePath } = useOrg();
  const { data, isPending, isError, error } = useWorkflow(org.id, workflowId);
  if (isPending) {
    return (
      <div aria-label="Loading workflow" className="max-w-3xl space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (isError || !data) {
    const notFound = (error as { status?: number } | null)?.status === 404;
    return (
      <>
        <PageHeader
          title={notFound ? 'Workflow not found' : 'Workflow'}
          breadcrumbs={[{ label: 'Automations', to: `${basePath}/automations` }]}
        />
        {notFound ? (
          <p className="text-muted-foreground text-sm">
            This workflow does not exist, or you cannot see it.
          </p>
        ) : (
          <LoadError what="the workflow" />
        )}
      </>
    );
  }
  // Re-mount when the saved version changes, so the form always starts from what is stored.
  return (
    <WorkflowBuilder key={`${data.id}:${data.version}:${data.archivedAt ?? ''}`} workflow={data} />
  );
}
