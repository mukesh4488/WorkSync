import { todayIso } from '@worksync/shared';
import { CalendarRange } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { sprintTiming } from './sprint-logic';
import { SprintProgress } from './sprint-parts';
import { useSprints } from './use-sprints';

/** The sprint that is running in the workspace, with its progress and days left. */
export function ActiveSprintCard({
  orgId,
  basePath,
  workspaceId,
}: {
  orgId: string;
  basePath: string;
  workspaceId: string | undefined;
}) {
  const { data, isPending } = useSprints(
    orgId,
    { workspaceId, status: 'ACTIVE' },
    Boolean(workspaceId),
  );
  const sprint = data?.[0];
  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CalendarRange className="size-4.5" aria-hidden /> Active sprint
        </CardTitle>
        {!sprint && !isPending && (
          <CardDescription>
            No sprint is running.{' '}
            <Link to={`${basePath}/sprints`} className="text-primary underline">
              Open sprints
            </Link>
          </CardDescription>
        )}
      </CardHeader>
      {isPending && workspaceId ? (
        <CardContent>
          <Skeleton className="h-10 w-full" />
        </CardContent>
      ) : sprint ? (
        <CardContent>
          <Link
            to={`${basePath}/sprints/${sprint.id}`}
            className="focus-visible:ring-ring block rounded-lg focus-visible:ring-2 focus-visible:outline-none"
          >
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium">{sprint.name}</span>
              <span className="text-muted-foreground text-sm">
                {sprintTiming(sprint, todayIso())}
              </span>
            </div>
            <SprintProgress sprint={sprint} />
            {sprint.goal && (
              <p className="text-muted-foreground mt-2 line-clamp-2 text-sm">{sprint.goal}</p>
            )}
          </Link>
        </CardContent>
      ) : null}
    </Card>
  );
}
