import { Permission, todayIso, type SprintDto } from '@worksync/shared';
import { CalendarRange, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { useCurrentWorkspace } from '@/features/organizations/use-current-workspace';
import { groupSprints, sprintTiming } from './sprint-logic';
import { dateRange, SprintProgress, SprintStatusBadge, VelocityChart } from './sprint-parts';
import { SprintFormDialog } from './sprint-form-dialog';
import { useSprints, useVelocity } from './use-sprints';

function SprintCard({ sprint, to }: { sprint: SprintDto; to: string }) {
  return (
    <li>
      <Link
        to={to}
        className="bg-card hover:shadow-sm focus-visible:ring-ring block h-full rounded-xl border p-5 transition-shadow focus-visible:ring-2 focus-visible:outline-none"
      >
        <div className="flex items-start justify-between gap-2">
          <h3 className="truncate font-semibold">{sprint.name}</h3>
          <SprintStatusBadge status={sprint.status} />
        </div>
        <p className="text-muted-foreground mt-1 text-xs">
          {dateRange(sprint)} · {sprintTiming(sprint, todayIso())}
        </p>
        {sprint.goal && <p className="mt-3 line-clamp-2 text-sm">{sprint.goal}</p>}
        <div className="mt-4">
          <SprintProgress sprint={sprint} />
        </div>
      </Link>
    </li>
  );
}

function Section({
  title,
  sprints,
  basePath,
}: {
  title: string;
  sprints: SprintDto[];
  basePath: string;
}) {
  if (sprints.length === 0) return null;
  return (
    <section className="mb-8" aria-label={title}>
      <h2 className="text-muted-foreground mb-3 text-sm font-semibold tracking-wide uppercase">
        {title}
      </h2>
      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {sprints.map((s) => (
          <SprintCard key={s.id} sprint={s} to={`${basePath}/sprints/${s.id}`} />
        ))}
      </ul>
    </section>
  );
}

export function SprintsPage() {
  const { org, basePath, can } = useOrg();
  const { current } = useCurrentWorkspace(org.id);
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const canManage = can(Permission.SPRINT_MANAGE);
  const {
    data: sprints,
    isPending,
    isError,
  } = useSprints(org.id, { workspaceId: current?.id }, Boolean(current));
  const { data: velocity } = useVelocity(org.id, current?.id, Boolean(current));
  const groups = sprints ? groupSprints(sprints) : null;

  return (
    <>
      <PageHeader
        title="Sprints"
        description={
          current
            ? `Time-boxed plans for the workspace “${current.name}”. A sprint can hold tasks from any of its projects.`
            : undefined
        }
        actions={
          canManage && (
            <Button onClick={() => setCreating(true)} disabled={!current}>
              <Plus /> New sprint
            </Button>
          )
        }
      />

      {isPending || !current ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-busy>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-40 rounded-xl" />
          ))}
        </div>
      ) : isError ? (
        <p className="py-10 text-center text-sm">Could not load sprints.</p>
      ) : sprints.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
            <span className="bg-accent text-accent-foreground flex size-12 items-center justify-center rounded-xl">
              <CalendarRange className="size-6" aria-hidden />
            </span>
            <p className="font-medium">No sprints yet</p>
            <p className="text-muted-foreground max-w-sm text-sm">
              {canManage
                ? 'Create a sprint, add tasks from your projects, then start it to track progress on a board.'
                : 'Ask an Owner, Admin or Project Manager to plan the first sprint.'}
            </p>
            {canManage && (
              <Button onClick={() => setCreating(true)}>
                <Plus /> New sprint
              </Button>
            )}
          </CardContent>
        </Card>
      ) : (
        <>
          {groups!.ACTIVE.length === 0 && (
            <p className="text-muted-foreground mb-6 text-sm">
              No sprint is running in this workspace right now.
            </p>
          )}
          <Section title="Active" sprints={groups!.ACTIVE} basePath={basePath} />
          <Section title="Planned" sprints={groups!.PLANNED} basePath={basePath} />
          {velocity && velocity.length > 0 && (
            <Card className="mb-8">
              <CardHeader>
                <CardTitle className="text-base">Velocity</CardTitle>
              </CardHeader>
              <CardContent>
                <VelocityChart data={velocity} />
              </CardContent>
            </Card>
          )}
          <Section title="Completed" sprints={groups!.COMPLETED} basePath={basePath} />
        </>
      )}

      {creating && current && (
        <SprintFormDialog
          open
          onOpenChange={setCreating}
          orgId={org.id}
          workspaceId={current.id}
          workspaceName={current.name}
          suggestedName={`Sprint ${(sprints?.length ?? 0) + 1}`}
          onSaved={(s) => void navigate(`${basePath}/sprints/${s.id}`)}
        />
      )}
    </>
  );
}
