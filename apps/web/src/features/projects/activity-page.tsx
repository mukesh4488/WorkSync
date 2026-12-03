import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { ActivityList } from './activity-feed';
import { useProjectCtx } from './project-context';
import { useProjectActivity } from './use-projects';

export function ActivityPage() {
  const { org } = useOrg();
  const { project } = useProjectCtx();
  const [page, setPage] = useState(1);
  const { data, isPending } = useProjectActivity(org.id, project.id, page);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.limit)) : 1;

  return (
    <Card className="max-w-3xl">
      <CardContent className="pt-6">
        {isPending ? (
          <Skeleton className="h-24 w-full" />
        ) : (
          <ActivityList items={data?.items ?? []} />
        )}
        {data && data.total > data.limit && (
          <div className="mt-6 flex items-center justify-between text-sm">
            <span className="text-muted-foreground">
              Page {page} of {pages}
            </span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
              >
                Newer
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={page >= pages}
                onClick={() => setPage(page + 1)}
              >
                Older
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
