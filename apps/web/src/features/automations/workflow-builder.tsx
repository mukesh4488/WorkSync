import {
  TASK_PRIORITIES,
  TASK_STATUSES,
  WORKFLOW_COMMENT_MAX,
  WORKFLOW_DESCRIPTION_MAX,
  WORKFLOW_MAX_ACTIONS,
  WORKFLOW_MAX_CONDITIONS,
  WORKFLOW_NAME_MAX,
  WORKFLOW_TRIGGER_TYPES,
  Permission,
  createWorkflowSchema,
  type WorkflowDto,
} from '@worksync/shared';
import { ArrowDown, ArrowUp, History, Loader2, Plus, Power, PowerOff, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useGitHub } from '@/features/integrations/use-github';
import { useOrg } from '@/features/organizations/org-context';
import { useMembers, useWorkspaces } from '@/features/organizations/use-organizations';
import { PRIORITY_LABELS, STATUS_LABELS } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import { ACTION_LABELS, CONDITION_LABELS, TRIGGER_LABELS } from './automation-meta';
import { FieldError, Pick, WorkflowStateBadge } from './automation-parts';
import { DryRunPanel } from './dry-run-panel';
import { useScopeLabels, useWorkflowMutations } from './use-automations';
import {
  emptyForm,
  fromWorkflow,
  moveItem,
  newAction,
  newCondition,
  serverFieldErrors,
  toCreateInput,
  toUpdateInput,
  validateForm,
  type ActionForm,
  type ConditionForm,
  type FieldErrors,
  type WorkflowFormState,
} from './workflow-form';

const ANY = '__any__';
const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label }));
const STATUS_OPTIONS = TASK_STATUSES.map((s) => ({ value: s, label: STATUS_LABELS[s] }));
const PRIORITY_OPTIONS = TASK_PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABELS[p] }));

interface Pickers {
  people: { value: string; label: string }[];
  labels: { value: string; label: string }[];
  repositories: { value: string; label: string }[];
}

function ConditionRow({
  index,
  value,
  onChange,
  onRemove,
  errors,
  pickers,
}: {
  index: number;
  value: ConditionForm;
  onChange: (c: ConditionForm) => void;
  onRemove: () => void;
  errors: FieldErrors;
  pickers: Pickers;
}) {
  const at = (f: string) => errors[`conditions.${index}.${f}`];
  const toggle = <T extends string>(list: T[], v: T): T[] =>
    list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
  return (
    <li className="space-y-2 rounded-md border p-3">
      <div className="flex items-start gap-2">
        <Pick
          className="flex-1"
          label={`Condition ${index + 1} type`}
          value={value.type}
          onChange={(t) =>
            onChange({ ...newCondition(t as ConditionForm['type']), key: value.key })
          }
          options={options(CONDITION_LABELS)}
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={`Remove condition ${index + 1}`}
          onClick={onRemove}
        >
          <Trash2 />
        </Button>
      </div>
      {value.type === 'task.status_in' && (
        <fieldset className="flex flex-wrap gap-3" aria-label={`Condition ${index + 1} statuses`}>
          {STATUS_OPTIONS.map((o) => (
            <label key={o.value} className="flex items-center gap-1.5 text-sm">
              <Checkbox
                checked={value.statuses.includes(o.value)}
                onCheckedChange={() =>
                  onChange({ ...value, statuses: toggle(value.statuses, o.value) })
                }
              />
              {o.label}
            </label>
          ))}
        </fieldset>
      )}
      {value.type === 'task.priority_in' && (
        <fieldset className="flex flex-wrap gap-3" aria-label={`Condition ${index + 1} priorities`}>
          {PRIORITY_OPTIONS.map((o) => (
            <label key={o.value} className="flex items-center gap-1.5 text-sm">
              <Checkbox
                checked={value.priorities.includes(o.value)}
                onCheckedChange={() =>
                  onChange({ ...value, priorities: toggle(value.priorities, o.value) })
                }
              />
              {o.label}
            </label>
          ))}
        </fieldset>
      )}
      {value.type === 'task.has_label' && (
        <Pick
          label={`Condition ${index + 1} label`}
          value={value.labelId}
          onChange={(labelId) => onChange({ ...value, labelId })}
          options={pickers.labels}
          placeholder="Choose a label"
        />
      )}
      <FieldError message={at('statuses') ?? at('priorities') ?? at('labelId') ?? at('')} />
    </li>
  );
}

function ActionRow({
  index,
  count,
  value,
  onChange,
  onRemove,
  onMove,
  errors,
  pickers,
}: {
  index: number;
  count: number;
  value: ActionForm;
  onChange: (a: ActionForm) => void;
  onRemove: () => void;
  onMove: (direction: -1 | 1) => void;
  errors: FieldErrors;
  pickers: Pickers;
}) {
  const at = (f: string) => errors[`actions.${index}.${f}`];
  const n = index + 1;
  return (
    <li className="space-y-2 rounded-md border p-3">
      <div className="flex items-start gap-2">
        <span className="text-muted-foreground w-12 pt-2 text-xs font-medium">Step {n}</span>
        <Pick
          className="flex-1"
          label={`Step ${n} action`}
          value={value.type}
          onChange={(t) => onChange({ ...newAction(t as ActionForm['type']), key: value.key })}
          options={options(ACTION_LABELS)}
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={`Move step ${n} up`}
          disabled={index === 0}
          onClick={() => onMove(-1)}
        >
          <ArrowUp />
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={`Move step ${n} down`}
          disabled={index === count - 1}
          onClick={() => onMove(1)}
        >
          <ArrowDown />
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={`Remove step ${n}`}
          onClick={onRemove}
        >
          <Trash2 />
        </Button>
      </div>
      {value.type === 'task.set_status' && (
        <Pick
          label={`Step ${n} status`}
          value={value.status}
          onChange={(v) => onChange({ ...value, status: v as ActionForm['status'] })}
          options={STATUS_OPTIONS}
          error={at('status')}
        />
      )}
      {value.type === 'task.set_priority' && (
        <Pick
          label={`Step ${n} priority`}
          value={value.priority}
          onChange={(v) => onChange({ ...value, priority: v as ActionForm['priority'] })}
          options={PRIORITY_OPTIONS}
          error={at('priority')}
        />
      )}
      {value.type === 'task.assign' && (
        <Pick
          label={`Step ${n} person`}
          value={value.userId}
          onChange={(userId) => onChange({ ...value, userId })}
          options={pickers.people}
          placeholder="Choose a person"
          error={at('userId')}
        />
      )}
      {value.type === 'task.add_label' && (
        <Pick
          label={`Step ${n} label`}
          value={value.labelId}
          onChange={(labelId) => onChange({ ...value, labelId })}
          options={pickers.labels}
          placeholder="Choose a label"
          error={at('labelId')}
        />
      )}
      {value.type === 'task.add_comment' && (
        <div className="space-y-1">
          <Textarea
            aria-label={`Step ${n} comment`}
            aria-invalid={Boolean(at('text'))}
            rows={3}
            maxLength={WORKFLOW_COMMENT_MAX}
            value={value.text}
            onChange={(e) => onChange({ ...value, text: e.target.value })}
            placeholder="Plain text. It is posted as an automatic comment, not as a person."
          />
          <FieldError message={at('text')} />
        </div>
      )}
      <FieldError message={at('')} />
    </li>
  );
}

/**
 * The form builder for a workflow (a new one, or an existing one). It only collects choices and
 * hands them to the shared schema and the server, which own every rule.
 */
export function WorkflowBuilder({ workflow }: { workflow?: WorkflowDto }) {
  const { org, can, basePath } = useOrg();
  const navigate = useNavigate();
  const editing = Boolean(workflow);
  const archived = Boolean(workflow?.archivedAt);
  const canManage = can(Permission.WORKFLOW_MANAGE);
  const readOnly = !canManage || archived;

  const { data: workspaces = [] } = useWorkspaces(org.id);
  const { data: members = [] } = useMembers(org.id);
  const github = useGitHub(org.id);
  const { create, update, setEnabled } = useWorkflowMutations(org.id);

  const [state, setState] = useState<WorkflowFormState>(() =>
    workflow ? fromWorkflow(workflow) : emptyForm(),
  );
  const form: WorkflowFormState = {
    ...state,
    workspaceId: state.workspaceId || workspaces[0]?.id || '',
  };
  const [errors, setErrors] = useState<FieldErrors>({});
  const [banner, setBanner] = useState<string | null>(null);
  const scope = useScopeLabels(org.id, form.workspaceId, form.projectId || null);
  const set = (patch: Partial<WorkflowFormState>) => setState({ ...form, ...patch });

  const pickers: Pickers = {
    people: members.map((m) => ({ value: m.userId, label: m.name })),
    labels: scope.labels.map((l) => ({
      value: l.id,
      label: form.projectId ? l.name : `${l.name} (${l.projectKey})`,
    })),
    repositories: (github.data?.repositories ?? [])
      .filter((r) => r.workspaceId === form.workspaceId)
      .map((r) => ({ value: r.id, label: r.fullName })),
  };

  function fail(fields: FieldErrors, message: string | null) {
    setErrors(fields);
    setBanner(message);
  }

  function save(enabled: boolean) {
    const problems = validateForm(form);
    if (Object.keys(problems).length) return fail(problems, null);
    fail({}, null);
    const onError = (e: unknown) => {
      const { fields, banner: b } = serverFieldErrors(e);
      fail(fields, b ?? (Object.keys(fields).length ? null : 'The workflow could not be saved.'));
      if (!Object.keys(fields).length) toastError(e);
    };
    if (workflow) {
      update.mutate(
        { id: workflow.id, input: toUpdateInput(form) },
        { onSuccess: () => toast.success('Workflow saved'), onError },
      );
    } else {
      create.mutate(createWorkflowSchema.parse(toCreateInput(form, enabled)), {
        onSuccess: (w) => {
          toast.success(enabled ? 'Workflow saved and turned on' : 'Draft saved (turned off)');
          navigate(`${basePath}/automations/${w.id}`, { replace: true });
        },
        onError,
      });
    }
  }

  const saving = create.isPending || update.isPending;
  const problemCount = Object.keys(errors).length;
  const summary = useRef<HTMLDivElement>(null);
  // Move keyboard and screen-reader focus to the problem summary when saving fails.
  useEffect(() => {
    if (problemCount > 0 || banner) summary.current?.focus();
  }, [problemCount, banner]);
  const t = form.trigger;
  const anyOpt = (o: { value: string; label: string }[], any: string) => [
    { value: ANY, label: any },
    ...o,
  ];

  return (
    <>
      <PageHeader
        title={workflow ? workflow.name : 'New workflow'}
        description={
          workflow
            ? undefined
            : 'Choose what starts it, which tasks it applies to, and what it should do.'
        }
        breadcrumbs={[
          { label: 'Automations', to: `${basePath}/automations` },
          { label: workflow ? workflow.name : 'New workflow' },
        ]}
        actions={
          workflow && (
            <>
              <WorkflowStateBadge workflow={workflow} />
              <Button asChild variant="ghost" size="sm">
                <Link to={`${basePath}/automations/${workflow.id}/history`}>
                  <History /> History
                </Link>
              </Button>
              {canManage && !archived && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={setEnabled.isPending}
                  onClick={() =>
                    setEnabled.mutate(
                      { id: workflow.id, enabled: !workflow.enabled },
                      {
                        onSuccess: () =>
                          toast.success(
                            workflow.enabled ? 'Workflow turned off' : 'Workflow turned on',
                          ),
                        onError: toastError,
                      },
                    )
                  }
                >
                  {workflow.enabled ? <PowerOff /> : <Power />}
                  {workflow.enabled ? 'Turn off' : 'Turn on'}
                </Button>
              )}
            </>
          )
        }
      />

      {archived && (
        <p role="status" className="mb-4 rounded-md border bg-slate-50 p-3 text-sm">
          This workflow is archived. It cannot run, be changed or be turned on again. Its history is
          still available.
        </p>
      )}
      {!canManage && !archived && (
        <p role="status" className="mb-4 rounded-md border bg-slate-50 p-3 text-sm">
          You can look at this workflow. Only Owners and Admins can change it.
        </p>
      )}

      <form
        className="max-w-3xl space-y-6"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!readOnly) save(editing ? (workflow?.enabled ?? false) : false);
        }}
      >
        {(problemCount > 0 || banner) && (
          <div
            ref={summary}
            tabIndex={-1}
            role="alert"
            className="border-destructive/40 bg-red-50 rounded-md border p-3 text-sm"
          >
            {banner ??
              `Please fix ${problemCount} ${problemCount === 1 ? 'problem' : 'problems'} below.`}
          </div>
        )}
        <fieldset disabled={readOnly} className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Name and scope</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="wf-name">Name</Label>
                <Input
                  id="wf-name"
                  value={form.name}
                  maxLength={WORKFLOW_NAME_MAX}
                  aria-invalid={Boolean(errors.name)}
                  aria-describedby={errors.name ? 'wf-name-error' : undefined}
                  onChange={(e) => set({ name: e.target.value })}
                />
                <FieldError id="wf-name-error" message={errors.name} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wf-desc">Description (optional)</Label>
                <Textarea
                  id="wf-desc"
                  rows={2}
                  maxLength={WORKFLOW_DESCRIPTION_MAX}
                  value={form.description}
                  aria-invalid={Boolean(errors.description)}
                  onChange={(e) => set({ description: e.target.value })}
                />
                <FieldError message={errors.description} />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>Workspace</Label>
                  <Pick
                    label="Workspace"
                    value={form.workspaceId}
                    disabled={editing}
                    onChange={(workspaceId) => set({ workspaceId, projectId: '' })}
                    options={workspaces.map((w) => ({ value: w.id, label: w.name }))}
                    error={errors.workspaceId}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>Applies to</Label>
                  <Pick
                    label="Project"
                    value={form.projectId || ANY}
                    disabled={editing}
                    onChange={(v) => set({ projectId: v === ANY ? '' : v })}
                    options={anyOpt(
                      scope.projects.map((p) => ({ value: p.id, label: p.name })),
                      'All projects in the workspace',
                    )}
                    error={errors.projectId}
                  />
                </div>
              </div>
              {editing && (
                <p className="text-muted-foreground text-xs">
                  The workspace and project cannot be changed after the workflow is created.
                </p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">When this happens</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <Pick
                label="Trigger"
                value={t.type}
                onChange={(type) =>
                  set({
                    trigger: {
                      ...t,
                      type: type as typeof t.type,
                      from: '',
                      to: '',
                      userId: '',
                      repositoryId: '',
                    },
                  })
                }
                options={WORKFLOW_TRIGGER_TYPES.map((x) => ({
                  value: x,
                  label: TRIGGER_LABELS[x],
                }))}
                error={errors['trigger.type'] ?? errors.trigger}
              />
              {t.type === 'task.status_changed' && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Pick
                    label="From status"
                    value={t.from || ANY}
                    onChange={(v) =>
                      set({ trigger: { ...t, from: v === ANY ? '' : (v as typeof t.from) } })
                    }
                    options={anyOpt(STATUS_OPTIONS, 'Any status')}
                    error={errors['trigger.from']}
                  />
                  <Pick
                    label="To status"
                    value={t.to || ANY}
                    onChange={(v) =>
                      set({ trigger: { ...t, to: v === ANY ? '' : (v as typeof t.to) } })
                    }
                    options={anyOpt(STATUS_OPTIONS, 'Any status')}
                    error={errors['trigger.to']}
                  />
                </div>
              )}
              {t.type === 'task.assigned' && (
                <Pick
                  label="Only when assigned person is"
                  value={t.userId || ANY}
                  onChange={(v) => set({ trigger: { ...t, userId: v === ANY ? '' : v } })}
                  options={anyOpt(pickers.people, 'Anyone')}
                  error={errors['trigger.userId']}
                />
              )}
              {t.type === 'github.pull_request.merged' && (
                <>
                  <Pick
                    label="Only for repository"
                    value={t.repositoryId || ANY}
                    onChange={(v) => set({ trigger: { ...t, repositoryId: v === ANY ? '' : v } })}
                    options={anyOpt(pickers.repositories, 'Any repository')}
                    error={errors['trigger.repositoryId']}
                  />
                  <p className="text-muted-foreground text-xs">
                    Starts once for each task linked to the pull request, when the pull request is
                    merged. A task is linked when its key (for example WS-12) is in the pull
                    request’s title or branch name.
                  </p>
                </>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Only if (optional)</CardTitle>
              <CardDescription>
                All conditions must be true for the workflow to run.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {form.conditions.length > 0 && (
                <ul className="space-y-3" aria-label="Conditions">
                  {form.conditions.map((c, i) => (
                    <ConditionRow
                      key={c.key}
                      index={i}
                      value={c}
                      errors={errors}
                      pickers={pickers}
                      onChange={(next) =>
                        set({ conditions: form.conditions.map((x, j) => (j === i ? next : x)) })
                      }
                      onRemove={() =>
                        set({ conditions: form.conditions.filter((_, j) => j !== i) })
                      }
                    />
                  ))}
                </ul>
              )}
              <FieldError message={errors.conditions} />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={form.conditions.length >= WORKFLOW_MAX_CONDITIONS}
                onClick={() => set({ conditions: [...form.conditions, newCondition()] })}
              >
                <Plus /> Add condition
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Then do this</CardTitle>
              <CardDescription>
                Steps run in order, as “System (workflow)”. Up to {WORKFLOW_MAX_ACTIONS} steps.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <ol className="space-y-3" aria-label="Actions">
                {form.actions.map((a, i) => (
                  <ActionRow
                    key={a.key}
                    index={i}
                    count={form.actions.length}
                    value={a}
                    errors={errors}
                    pickers={pickers}
                    onChange={(next) =>
                      set({ actions: form.actions.map((x, j) => (j === i ? next : x)) })
                    }
                    onRemove={() => set({ actions: form.actions.filter((_, j) => j !== i) })}
                    onMove={(d) => set({ actions: moveItem(form.actions, i, d) })}
                  />
                ))}
              </ol>
              <FieldError message={errors.actions} />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={form.actions.length >= WORKFLOW_MAX_ACTIONS}
                onClick={() => set({ actions: [...form.actions, newAction()] })}
              >
                <Plus /> Add step
              </Button>
            </CardContent>
          </Card>
        </fieldset>

        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2">
            {editing ? (
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="animate-spin" aria-hidden />} Save changes
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving}
                  onClick={() => save(false)}
                >
                  Save as draft
                </Button>
                <Button type="button" disabled={saving} onClick={() => save(true)}>
                  {saving && <Loader2 className="animate-spin" aria-hidden />} Save and turn on
                </Button>
              </>
            )}
            <Button asChild variant="ghost">
              <Link to={`${basePath}/automations`}>Cancel</Link>
            </Button>
            {!editing && (
              <p className="text-muted-foreground text-xs">
                A draft is saved switched off, so nothing runs until you turn it on.
              </p>
            )}
          </div>
        )}
      </form>

      {canManage && !archived && (
        <div className="mt-6 max-w-3xl">
          <DryRunPanel orgId={org.id} form={form} projects={scope.projects} members={members} />
        </div>
      )}
    </>
  );
}
