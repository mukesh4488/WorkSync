import { Building2, FolderKanban, UserCircle } from 'lucide-react';
import { Link } from 'react-router-dom';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useUser } from '@/features/auth/use-auth';

export function DashboardPage() {
  const user = useUser();
  const firstName = user.name.split(/\s+/)[0];

  return (
    <>
      <PageHeader
        title={`Welcome, ${firstName}`}
        description="Your WorkSync home. Project data appears here once you have an organization."
      />

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <div className="bg-accent text-accent-foreground mb-2 flex size-10 items-center justify-center rounded-lg">
              <Building2 className="size-5" aria-hidden />
            </div>
            <CardTitle className="flex items-center gap-2">
              Create your organization <Badge variant="secondary">Phase 4</Badge>
            </CardTitle>
            <CardDescription>
              An organization is your team's home: members, roles, workspaces and projects live
              inside it.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button disabled>Create organization</Button>
            <p className="text-muted-foreground mt-2 text-xs">Not available yet.</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="bg-accent text-accent-foreground mb-2 flex size-10 items-center justify-center rounded-lg">
              <UserCircle className="size-5" aria-hidden />
            </div>
            <CardTitle>Your account</CardTitle>
            <CardDescription>Signed in as {user.email}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            <Button asChild variant="outline">
              <Link to="/settings/profile">Edit profile</Link>
            </Button>
            <Button asChild variant="outline">
              <Link to="/settings/profile">Change password</Link>
            </Button>
          </CardContent>
        </Card>

        <Card className="md:col-span-2">
          <CardHeader>
            <div className="bg-muted text-muted-foreground mb-2 flex size-10 items-center justify-center rounded-lg">
              <FolderKanban className="size-5" aria-hidden />
            </div>
            <CardTitle>No projects yet</CardTitle>
            <CardDescription>
              Projects, tasks and sprint progress will show up here after organizations and projects
              are available (roadmap phases 4–5). Nothing on this page is sample data.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    </>
  );
}
