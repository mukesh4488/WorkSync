import { Permission } from '@worksync/shared';
import { FolderKanban, Layers, UserPlus, Users } from 'lucide-react';
import { Link } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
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

      <div className="grid gap-4 sm:grid-cols-3">
        <Stat
          icon={Users}
          label="Members"
          value={detail?.memberCount}
          to={`${basePath}/settings/members`}
        />
        <Stat
          icon={Layers}
          label="Workspaces"
          value={detail?.workspaceCount}
          to={`${basePath}/settings/workspace`}
        />
        <Card>
          <CardHeader className="pb-2">
            <div className="bg-accent text-accent-foreground flex size-9 items-center justify-center rounded-lg">
              <Layers className="size-4.5" aria-hidden />
            </div>
          </CardHeader>
          <CardContent>
            <p className="truncate text-xl font-semibold tracking-tight">{current?.name ?? '…'}</p>
            <p className="text-muted-foreground text-sm">Current workspace</p>
          </CardContent>
        </Card>
      </div>

      <Card className="mt-4">
        <CardHeader>
          <div className="bg-muted text-muted-foreground mb-2 flex size-10 items-center justify-center rounded-lg">
            <FolderKanban className="size-5" aria-hidden />
          </div>
          <CardTitle className="flex items-center gap-2">
            No projects yet <Badge variant="secondary">Phase 5</Badge>
          </CardTitle>
          <CardDescription>
            Projects, tasks and sprint progress will appear here once projects are available.
            Nothing on this page is sample data: the numbers above come from your organization.
          </CardDescription>
        </CardHeader>
      </Card>
    </>
  );
}
