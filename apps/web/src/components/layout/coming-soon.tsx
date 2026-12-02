import { Construction } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { PageHeader } from './page-header';

/**
 * Honest placeholder for a screen that is on the roadmap but not built yet.
 * It never pretends to work: it says what is planned and when.
 */
export function ComingSoon({
  title,
  summary,
  phase,
  planned,
}: {
  title: string;
  summary?: string;
  phase?: number;
  planned?: string[];
}) {
  return (
    <>
      <PageHeader title={title} description={summary} />
      <Card className="max-w-2xl">
        <CardContent className="space-y-5 pt-6">
          <div className="flex items-center gap-3">
            <span className="bg-accent text-accent-foreground flex size-10 items-center justify-center rounded-lg">
              <Construction className="size-5" aria-hidden />
            </span>
            <div>
              <p className="font-medium">Not available yet</p>
              <p className="text-muted-foreground text-sm">
                Planned for roadmap{phase ? ` phase ${phase}` : ''}.
              </p>
            </div>
            <Badge variant="secondary" className="ml-auto">
              Coming later
            </Badge>
          </div>
          {planned && planned.length > 0 && (
            <div>
              <p className="mb-2 text-sm font-medium">What will be here</p>
              <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
                {planned.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          <Button asChild variant="outline" size="sm">
            <Link to="/dashboard">Back to dashboard</Link>
          </Button>
        </CardContent>
      </Card>
    </>
  );
}
