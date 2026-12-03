import { Permission } from '@worksync/shared';
import { FolderKanban, Layers, SquareCheckBig, TriangleAlert, UserPlus, Users } from 'lucide-react';
import { Link } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { ActiveSprintCard } from '@/features/sprints/active-sprint-card';
import { useOrgStats } from '@/features/projects/use-projects';
import { ROLE_LABELS } from '@/lib/role-labels';
import { useOrg } from './org-context';
import { useCurrentWorkspace } from './use-current-workspace';
import { useOrganizationDetail } from './use-organizations';

function Stat({
  icon: Icon,
  label,
  value,
  to,
}: {
  icon: typeof Users;
  label: string;
  value: number | undefined;
  to: string;
}) {
  return (
    <Card className="transition-shadow hover:shadow-sm">
      <Link to={to} className="block rounded-xl focus-visible:ring-2 focus-visible:ring-ring">
        <CardHeader className="pb-2">
          <div className="bg-accent text-accent-foreground flex size-9 items-center justify-center rounded-lg">
            <Icon className="size-4.5" aria-hidden />
          </div>
        </CardHeader>
        <CardContent>
          {value === undefined ? (
            <Skeleton className="h-8 w-12" />
          ) : (
            <p className="text-3xl font-semibold tracking-tight">{value}</p>
          )}
          <p className="text-muted-foreground text-sm">{label}</p>
        </CardContent>
      </Link>
    </Card>
  );
}

export function OrgDashboardPage() {
  const { org, basePath, can } = useOrg();
  const { data: detail } = useOrganizationDetail(org.id);
  const { data: stats } = useOrgStats(org.id);
  const { current } = useCurrentWorkspace(org.id);

  return (
    <>
      <PageHeader
        title={org.name}
        description={`Organization overview · you are ${ROLE_LABELS[org.role]}`}
        actions={
          can(Permission.MEMBER_MANAGE) && (
            <Button asChild>
              <Link to={`${basePath}/settings/members`}>
                <UserPlus /> Invite people
              </Link>
            </Button>
          )
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          icon={FolderKanban}
          label="Active projects"
          value={stats?.projects}
          to={`${basePath}/projects`}
        />
        <Stat
          icon={SquareCheckBig}
          label="My open tasks"
          value={stats?.myOpenTasks}
          to={`${basePath}/my-tasks`}
        />
        <Stat
          icon={TriangleAlert}
          label="Overdue tasks"
          value={stats?.overdueTasks}
          to={`${basePath}/projects`}
        />
        <Stat
          icon={Users}
          label="Members"
          value={detail?.memberCount}
          to={`${basePath}/settings/members`}
        />
      </div>

      <ActiveSprintCard orgId={org.id} basePath={basePath} workspaceId={current?.id} />

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Layers className="size-4.5" aria-hidden /> Workspace: {current?.name ?? '…'}
          </CardTitle>
          <CardDescription>
            {stats && stats.projects === 0
              ? 'No projects yet. '
              : 'Every number on this page is calculated from your organization’s real data. '}
            {can(Permission.PROJECT_MANAGE) && stats?.projects === 0 ? (
              <Link to={`${basePath}/projects`} className="text-primary underline">
                Create the first project
              </Link>
            ) : (
              <Link to={`${basePath}/projects`} className="text-primary underline">
                Open projects
              </Link>
            )}
          </CardDescription>
        </CardHeader>
      </Card>
    </>
  );
}
