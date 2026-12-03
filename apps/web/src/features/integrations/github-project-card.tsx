import { toast } from 'sonner';
import { Checkbox } from '@/components/ui/checkbox';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { useOrg } from '@/features/organizations/org-context';
import { useProjectCtx } from '@/features/projects/project-context';
import { useProjectMutations } from '@/features/projects/use-projects';
import { toastError } from '@/lib/toast-error';

/** Off by default. When on, a merged pull request that names a task in this project completes it. */
export function GitHubProjectCard() {
  const { org } = useOrg();
  const { project, canManage } = useProjectCtx();
  const { update } = useProjectMutations(org.id);
  const editable = canManage && !project.archivedAt;
  return (
    <Card>
      <CardHeader>
        <CardTitle>GitHub</CardTitle>
        <CardDescription>
          Pull requests that name a task of this project (like {project.key}-12 in the title or
          branch) are linked to it. Needs a connected repository in Settings → Integrations.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="flex max-w-lg items-start gap-3">
          <Checkbox
            id="github-merge-completes"
            checked={project.githubMergeCompletes}
            disabled={!editable || update.isPending}
            onCheckedChange={(checked) =>
              update.mutate(
                { id: project.id, githubMergeCompletes: checked === true },
                {
                  onSuccess: () => toast.success('Project updated'),
                  onError: toastError,
                },
              )
            }
          />
          <div className="space-y-1">
            <Label htmlFor="github-merge-completes">
              Complete a task when its pull request is merged
            </Label>
            <p className="text-muted-foreground text-xs">
              The task moves to Completed and the change is recorded as “System”. Tasks that are
              already completed or cancelled are left alone.
              {!canManage && ' Only Project Managers and above can change this.'}
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
