import type { DryRunResultDto, DryRunWorkflowInput } from '@worksync/shared';
import { Loader2, SearchCheck } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useTasks } from '@/features/projects/use-projects';
import { STATUS_LABELS } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import { CONDITION_LABELS, TRIGGER_LABELS } from './automation-meta';
import { LoadError, Pick } from './automation-parts';
import { useWorkflowMutations } from './use-automations';
import { toDryRunDefinition, type WorkflowFormState } from './workflow-form';

const ANY = '__any__';

const OUTCOME_TEXT: Record<DryRunResultDto['outcome'], { title: string; tone: string }> = {
  would_run: { title: 'It would run on this task.', tone: 'border-emerald-300 bg-emerald-50' },
  would_not_run: { title: 'It would not run on this task.', tone: 'border-amber-300 bg-amber-50' },
  invalid: { title: 'The workflow has problems to fix first.', tone: 'border-red-300 bg-red-50' },
  incomplete: {
    title: 'Not enough information to be sure.',
    tone: 'border-slate-300 bg-slate-50',
  },
};

const CHECK: Record<string, string> = {
  match: 'Would start it',
  no_match: 'Would not start it',
  not_checked: 'Not checked',
};

/**
 * What a dry run found. The wording is deliberately conditional ("would"): a dry run only reads,
 * it never executes an action, so nothing here may sound like something happened.
 */
export function DryRunResultView({ result }: { result: DryRunResultDto }) {
  const outcome = OUTCOME_TEXT[result.outcome];
  return (
    <section aria-label="Dry run result" className="space-y-3 text-sm">
      <div className={`rounded-md border p-3 ${outcome.tone}`}>
        <p className="font-medium">{outcome.title}</p>
        <p className="text-muted-foreground text-xs">
          This was a preview only. No action was run and nothing was changed.
        </p>
      </div>

      {result.issues.length > 0 && (
        <div>
          <p className="font-medium">Problems</p>
          <ul className="text-destructive list-disc pl-5">
            {result.issues.map((i, n) => (
              <li key={n}>
                {i.path ? `${i.path}: ` : ''}
                {i.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {result.scope && (
        <p>
          <span className="font-medium">Scope:</span> {result.scope.message}
        </p>
      )}
      {result.outcome !== 'invalid' && (
        <>
          <p>
            <span className="font-medium">Trigger:</span> {CHECK[result.trigger.result]} —{' '}
            {result.trigger.message}
          </p>
          <div>
            <p className="font-medium">Conditions</p>
            {result.conditions.length === 0 ? (
              <p className="text-muted-foreground">None (it applies to every matching task).</p>
            ) : (
              <ul className="list-disc pl-5">
                {result.conditions.map((c, i) => (
                  <li key={i}>
                    {CONDITION_LABELS[c.type as keyof typeof CONDITION_LABELS] ?? c.type}:{' '}
                    {c.passed === null ? 'Not checked' : c.passed ? 'Met' : 'Not met'}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <p className="font-medium">Actions it would take, in order</p>
            <ol className="list-decimal pl-5">
              {result.actions.map((a) => (
                <li key={a.step}>
                  Would: {a.summary}
                  {a.wouldChange === false && (
                    <span className="text-muted-foreground"> (already so; no change)</span>
                  )}
                  {a.wouldChange === true && (
                    <span className="text-muted-foreground"> (would change the task)</span>
                  )}
                </li>
              ))}
            </ol>
          </div>
        </>
      )}
      {result.notes.length > 0 && (
        <ul className="text-muted-foreground list-disc pl-5 text-xs">
          {result.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TaskPicker({
  orgId,
  projectId,
  value,
  onChange,
}: {
  orgId: string;
  projectId: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const { data, isPending, isError } = useTasks(orgId, projectId, { limit: 50 });
  if (isError) return <LoadError what="the tasks" />;
  return (
    <Pick
      label="Task to test with"
      value={value}
      onChange={onChange}
      placeholder={isPending ? 'Loading tasks…' : 'Choose a task'}
      options={(data?.items ?? []).map((t) => ({ value: t.id, label: `${t.key} · ${t.title}` }))}
    />
  );
}

/** "Try it on a task": sends the form as it is now (saved or not) and shows what it would do. */
export function DryRunPanel({
  orgId,
  form,
  projects,
  members,
}: {
  orgId: string;
  form: WorkflowFormState;
  projects: { id: string; name: string }[];
  members: { userId: string; name: string }[];
}) {
  const { dryRun } = useWorkflowMutations(orgId);
  const [projectId, setProjectId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [person, setPerson] = useState('');
  const [result, setResult] = useState<DryRunResultDto | null>(null);
  const taskProject = form.projectId || projectId;
  const statusOptions = [
    { value: ANY, label: 'Choose…' },
    ...Object.entries(STATUS_LABELS).map(([value, label]) => ({ value, label })),
  ];

  function run() {
    const t = form.trigger;
    const event =
      t.type === 'task.status_changed' && from && to
        ? { from, to }
        : t.type === 'task.assigned' && person
          ? { userId: person }
          : undefined;
    const body = {
      definition: toDryRunDefinition(form),
      taskId: taskId || undefined,
      event,
    } as unknown as DryRunWorkflowInput;
    dryRun.mutate(body, { onSuccess: setResult, onError: toastError });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <SearchCheck className="size-4" aria-hidden /> Try it (dry run)
        </CardTitle>
        <CardDescription>
          Pick a task to see what this workflow would do. It only looks: no action is run, nothing
          is changed and nothing is recorded.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          {!form.projectId && (
            <Pick
              label="Project of the test task"
              value={projectId}
              onChange={(v) => {
                setProjectId(v);
                setTaskId('');
              }}
              options={projects.map((p) => ({ value: p.id, label: p.name }))}
            />
          )}
          {taskProject && (
            <TaskPicker orgId={orgId} projectId={taskProject} value={taskId} onChange={setTaskId} />
          )}
        </div>
        {form.trigger.type === 'task.status_changed' && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Pick
              label="Sample change: from status"
              value={from}
              onChange={(v) => setFrom(v === ANY ? '' : v)}
              options={statusOptions}
            />
            <Pick
              label="Sample change: to status"
              value={to}
              onChange={(v) => setTo(v === ANY ? '' : v)}
              options={statusOptions}
            />
          </div>
        )}
        {form.trigger.type === 'task.assigned' && (
          <Pick
            label="Sample change: person assigned"
            value={person}
            onChange={setPerson}
            options={members.map((m) => ({ value: m.userId, label: m.name }))}
          />
        )}
        {form.trigger.type === 'github.pull_request.merged' && (
          <p className="text-muted-foreground text-xs">
            {TRIGGER_LABELS[form.trigger.type]} events are not simulated. The dry run still checks
            the task, the conditions and the steps.
          </p>
        )}
        <Button type="button" variant="outline" onClick={run} disabled={dryRun.isPending}>
          {dryRun.isPending && <Loader2 className="animate-spin" aria-hidden />} Run dry run
        </Button>
        {result && <DryRunResultView result={result} />}
      </CardContent>
    </Card>
  );
}
