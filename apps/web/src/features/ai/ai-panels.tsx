import type { AiSummaryKind, AiUnavailableReason, RiskSeverity } from '@worksync/shared';
import { AlertCircle, Loader2, ShieldAlert, Sparkles } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useAiRisks, useAiStatus, useAiSummary } from './use-ai';

const WHAT: Record<AiSummaryKind, string> = {
  project: 'project',
  sprint: 'sprint',
  task: 'task',
};

/** What a person reads when a request fails. Never the raw error. */
export function aiErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 429:
        return (
          error.message || 'You have used all your AI requests for now. Try again in a few minutes.'
        );
      case 503:
        return /not configured/i.test(error.message)
          ? 'AI is not set up on this server.'
          : 'The AI service is busy. Try again in a moment.';
      case 504:
        return 'The AI service took too long to answer. Try again.';
      case 502:
        return 'The AI service could not give a usable answer right now. Try again.';
      case 404:
        return 'This item was not found. It may have been deleted.';
      case 403:
        return 'You do not have access to this.';
    }
  }
  return 'Something went wrong. Try again.';
}

const REASONS: Record<AiUnavailableReason, string> = {
  not_configured:
    'AI is not set up on this server, so there is no written explanation. The measured risks above are still accurate.',
  timeout:
    'The AI service took too long, so there is no written explanation. The measured risks above are still accurate.',
  provider_error:
    'The AI service could not answer right now, so there is no written explanation. The measured risks above are still accurate.',
  rate_limited_by_provider:
    'The AI service is busy, so there is no written explanation. The measured risks above are still accurate.',
  withheld:
    'The AI answer was withheld because it mentioned numbers that were not measured. The measured risks above are still accurate.',
};

const SEVERITY: Record<RiskSeverity, { label: string; className: string }> = {
  HIGH: { label: 'High', className: 'border-red-300 bg-red-50 text-red-800' },
  MEDIUM: { label: 'Medium', className: 'border-amber-300 bg-amber-50 text-amber-800' },
  LOW: { label: 'Low', className: 'border-slate-300 bg-slate-50 text-slate-700' },
};

function Unavailable({ loading, failed }: { loading: boolean; failed: boolean }) {
  if (loading) return <Skeleton className="h-9 w-40" />;
  return (
    <p className="text-muted-foreground text-sm" role="status">
      {failed
        ? 'Could not check whether AI is available. Reload the page to try again.'
        : 'AI is not set up on this server. An administrator can turn it on (see the setup guide). Everything else works as usual.'}
    </p>
  );
}

function Failure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
      <AlertCircle className="text-destructive size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">{aiErrorText(error)}</p>
      {!(error instanceof ApiError && (error.status === 404 || error.status === 403)) && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

const AI_NOTE =
  'Written by AI from the records above. It can be wrong: check anything important against the data.';

/**
 * A summary of one project, sprint or task. It runs only when asked. The answer is shown as
 * plain text (React never treats it as HTML) and nothing it says can change a record.
 */
export function AiSummaryPanel({
  kind,
  id,
  inline = false,
}: {
  kind: AiSummaryKind;
  id: string;
  /** A lighter layout without a card, for use inside the task sheet. */
  inline?: boolean;
}) {
  const { org } = useOrg();
  const status = useAiStatus(org.id);
  const summary = useAiSummary(org.id);
  const run = () => summary.mutate({ kind, id });
  const ready = status.data?.configured === true;

  const body = (
    <div className="space-y-3">
      {!ready ? (
        <Unavailable loading={status.isPending} failed={status.isError} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" onClick={run} disabled={summary.isPending}>
              {summary.isPending ? (
                <Loader2 className="animate-spin" aria-hidden />
              ) : (
                <Sparkles aria-hidden />
              )}
              {summary.isPending
                ? 'Generating…'
                : summary.data
                  ? 'Generate again'
                  : `Summarize this ${WHAT[kind]}`}
            </Button>
            {!summary.data && !summary.isPending && !summary.isError && (
              <p className="text-muted-foreground text-xs">
                The AI reads only this {WHAT[kind]}’s records. Nothing is sent until you click.
              </p>
            )}
          </div>
          {summary.isPending && (
            <p role="status" className="text-muted-foreground text-sm">
              Generating a summary…
            </p>
          )}
          {summary.isError && <Failure error={summary.error} onRetry={run} />}
          {summary.data && !summary.isPending && (
            <figure className="m-0 space-y-1.5" aria-label="AI summary">
              <p className="text-sm leading-relaxed whitespace-pre-wrap">{summary.data.text}</p>
              <figcaption className="text-muted-foreground text-xs">{AI_NOTE}</figcaption>
            </figure>
          )}
        </>
      )}
    </div>
  );

  if (inline) {
    return (
      <section aria-label="AI summary">
        <h3 className="mb-1.5 text-sm font-medium">AI summary</h3>
        {body}
      </section>
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Sparkles className="size-4" aria-hidden /> AI summary
        </CardTitle>
        <CardDescription>A short written status of this {WHAT[kind]}.</CardDescription>
      </CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );
}

/**
 * Risks measured from the project's real data, and (when AI is on) a written explanation of
 * exactly those measurements. The list never depends on the model.
 */
export function AiRisksPanel({ projectId }: { projectId: string }) {
  const { org, basePath } = useOrg();
  const status = useAiStatus(org.id);
  const risks = useAiRisks(org.id);
  const run = () => risks.mutate(projectId);
  const data = risks.data;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldAlert className="size-4" aria-hidden /> Project risks
        </CardTitle>
        <CardDescription>
          Measured from tasks, sprints and automations. AI only explains the measurements.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" onClick={run} disabled={risks.isPending}>
            {risks.isPending ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : (
              <ShieldAlert aria-hidden />
            )}
            {risks.isPending ? 'Checking…' : data ? 'Check again' : 'Check risks'}
          </Button>
          {!data && !risks.isPending && !risks.isError && (
            <p className="text-muted-foreground text-xs">
              {status.data?.configured === false
                ? 'The measurements work without AI; only the written explanation needs it.'
                : 'Nothing is sent to the AI until you click.'}
            </p>
          )}
        </div>
        {risks.isPending && (
          <p role="status" className="text-muted-foreground text-sm">
            Measuring risks…
          </p>
        )}
        {risks.isError && <Failure error={risks.error} onRetry={run} />}
        {data && !risks.isPending && (
          <div className="space-y-4">
            {data.indicators.length === 0 ? (
              <p className="text-sm">No risks were measured for this project right now.</p>
            ) : (
              <ul aria-label="Measured risks" className="space-y-2">
                {data.indicators.map((i) => (
                  <li key={i.id} className="rounded-lg border p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline" className={cn(SEVERITY[i.severity].className)}>
                        {SEVERITY[i.severity].label}
                      </Badge>
                      <span className="font-medium">{i.title}</span>
                    </div>
                    <p className="text-muted-foreground mt-1">{i.detail}</p>
                    {i.taskKeys.length > 0 && (
                      <p className="text-muted-foreground mt-1 text-xs">
                        For example: {i.taskKeys.join(', ')}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <section aria-label="AI explanation" className="space-y-1.5">
              <h3 className="text-sm font-medium">Explanation</h3>
              {data.explanation.available ? (
                <>
                  <p className="text-sm leading-relaxed whitespace-pre-wrap">
                    {data.explanation.text}
                  </p>
                  <p className="text-muted-foreground text-xs">{AI_NOTE}</p>
                </>
              ) : (
                <p role="status" className="text-muted-foreground text-sm">
                  {REASONS[data.explanation.reason]}
                </p>
              )}
            </section>
            <p className="text-muted-foreground text-xs">
              Counts use today’s data.{' '}
              <a href={`${basePath}/analytics?project=${projectId}`} className="underline">
                Open analytics for this project
              </a>
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
