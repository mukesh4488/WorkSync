import {
  Permission,
  TASK_ESTIMATE_MAX,
  roleHasPermission,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type CommentDto,
  type TaskDetailDto,
  type TaskHistoryDto,
  type TaskPriority,
  type TaskStatus,
} from '@worksync/shared';
import { AiSummaryPanel } from '@/features/ai/ai-panels';
import { Link2, Loader2, Trash2, UserPlus, Tag, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useUser } from '@/features/auth/use-auth';
import { useOrg } from '@/features/organizations/org-context';
import { useMembers } from '@/features/organizations/use-organizations';
import { useOthersHere } from '@/features/realtime/presence-context';
import { syncDraft } from '@/lib/draft-sync';
import { PRIORITY_LABELS, STATUS_LABELS, formatDay, initials, relativeTime } from '@/lib/task-meta';
import { toastError } from '@/lib/toast-error';
import { GitHubLinksSection } from '@/features/integrations/github-links-section';
import { AttachmentsSection } from './attachments-section';
import { AssigneeStack, LabelChip, StatusBadge } from './task-parts';
import {
  useLabels,
  useProject,
  useTask,
  useTaskComments,
  useTaskHistory,
  useTaskMutations,
  useTasks,
} from './use-projects';

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_1fr] items-center gap-3 py-1.5">
      <span className="text-muted-foreground text-sm">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

// ------------------------------------------------------------------ history

export function describeHistory(h: TaskHistoryDto): string {
  switch (h.field) {
    case 'status':
      return `changed status from ${STATUS_LABELS[h.oldValue as TaskStatus] ?? h.oldValue} to ${STATUS_LABELS[h.newValue as TaskStatus] ?? h.newValue}`;
    case 'priority':
      return `changed priority from ${PRIORITY_LABELS[h.oldValue as TaskPriority] ?? h.oldValue} to ${PRIORITY_LABELS[h.newValue as TaskPriority] ?? h.newValue}`;
    case 'title':
      return `renamed the task from “${h.oldValue}” to “${h.newValue}”`;
    case 'description':
      return 'updated the description';
    case 'estimate':
      return h.newValue ? `set the estimate to ${h.newValue} points` : 'removed the estimate';
    case 'dueDate':
      return h.newValue ? `set the due date to ${formatDay(h.newValue)}` : 'removed the due date';
    case 'assignees':
      return h.newValue ? `set assignees to ${h.newValue}` : 'removed all assignees';
    case 'labels':
      return h.newValue ? `set labels to ${h.newValue}` : 'removed all labels';
    case 'dependency':
      return h.newValue ? `marked the task as ${h.newValue}` : 'removed a dependency';
    default:
      return `changed ${h.field}`;
  }
}

function HistoryPanel({
  orgId,
  taskId,
  active,
}: {
  orgId: string;
  taskId: string;
  active: boolean;
}) {
  const { data, isPending } = useTaskHistory(orgId, taskId, active);
  if (isPending) return <Skeleton className="h-16 w-full" />;
  if (!data?.length) return <p className="text-muted-foreground text-sm">No changes yet.</p>;
  return (
    <ul className="space-y-3">
      {data.map((h) => (
        <li key={h.id} className="text-sm">
          <span className="font-medium">{h.actor?.name ?? 'System'}</span> {describeHistory(h)}
          <span className="text-muted-foreground"> · {relativeTime(h.createdAt)}</span>
        </li>
      ))}
    </ul>
  );
}

// ----------------------------------------------------------------- comments

export function CommentItem({
  comment,
  orgId,
  taskId,
  canWrite,
  canModerate,
}: {
  comment: CommentDto;
  orgId: string;
  taskId: string;
  canWrite: boolean;
  canModerate: boolean;
}) {
  const me = useUser();
  const { editComment, deleteComment } = useTaskMutations(orgId);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(comment.body);
  // An automatic comment has no author: it is shown as automation, and nobody edits it.
  const authorName = comment.author?.name ?? 'Workflow automation';
  const mine = comment.author?.id === me.id;

  return (
    <li className="flex gap-3">
      <Avatar className="size-7">
        <AvatarFallback className="bg-accent text-accent-foreground text-[10px] font-semibold">
          {comment.author ? initials(comment.author.name) : '⚙'}
        </AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1">
        <p className="text-sm">
          <span className="font-medium">{authorName}</span>
          <span className="text-muted-foreground">
            {' '}
            · {relativeTime(comment.createdAt)}
            {comment.editedAt ? ' · edited' : ''}
          </span>
        </p>
        {editing ? (
          <div className="mt-1 space-y-2">
            <Textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={3}
              aria-label="Edit comment"
            />
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={!text.trim() || editComment.isPending}
                onClick={() =>
                  editComment.mutate(
                    { id: taskId, commentId: comment.id, body: text },
                    { onSuccess: () => setEditing(false), onError: toastError },
                  )
                }
              >
                Save
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          // Rendered as plain text (React escapes it), so pasted HTML or scripts cannot run.
          <p className="mt-0.5 text-sm whitespace-pre-wrap break-words">{comment.body}</p>
        )}
        {!editing && canWrite && (mine || canModerate) && (
          <div className="mt-1 flex gap-3 text-xs">
            {mine && (
              <button
                className="text-muted-foreground hover:text-foreground"
                onClick={() => setEditing(true)}
              >
                Edit
              </button>
            )}
            <button
              className="text-muted-foreground hover:text-destructive"
              onClick={() =>
                deleteComment.mutate({ id: taskId, commentId: comment.id }, { onError: toastError })
              }
            >
              Delete
            </button>
          </div>
        )}
      </div>
    </li>
  );
}

function CommentsPanel({
  orgId,
  taskId,
  canWrite,
  canModerate,
}: {
  orgId: string;
  taskId: string;
  canWrite: boolean;
  canModerate: boolean;
}) {
  const { data, isPending } = useTaskComments(orgId, taskId);
  const { addComment } = useTaskMutations(orgId);
  const [text, setText] = useState('');

  function submit() {
    if (!text.trim()) return;
    addComment.mutate(
      { id: taskId, body: text },
      { onSuccess: () => setText(''), onError: toastError },
    );
  }

  return (
    <div className="space-y-4">
      {isPending ? (
        <Skeleton className="h-12 w-full" />
      ) : data?.length ? (
        <ul className="space-y-4">
          {data.map((c) => (
            <CommentItem
              key={c.id}
              comment={c}
              orgId={orgId}
              taskId={taskId}
              canWrite={canWrite}
              canModerate={canModerate}
            />
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground text-sm">No comments yet.</p>
      )}
      {canWrite && (
        <div className="space-y-2">
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Write a comment… (Ctrl+Enter to send)"
            aria-label="New comment"
            rows={3}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit();
            }}
          />
          <Button size="sm" onClick={submit} disabled={!text.trim() || addComment.isPending}>
            {addComment.isPending && <Loader2 className="animate-spin" aria-hidden />} Comment
          </Button>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------- the main panel

/** Story points. Saved when the field loses focus or Enter is pressed. */
function EstimateField({
  value,
  disabled,
  onSave,
}: {
  value: number | null;
  disabled: boolean;
  onSave: (value: number | null) => void;
}) {
  const [text, setText] = useState(value === null ? '' : String(value));
  function commit() {
    const trimmed = text.trim();
    const next = trimmed === '' ? null : Number(trimmed);
    if (next !== null && (!Number.isInteger(next) || next < 0 || next > TASK_ESTIMATE_MAX)) {
      toast.error(`Use a whole number from 0 to ${TASK_ESTIMATE_MAX}.`);
      setText(value === null ? '' : String(value));
      return;
    }
    if (next !== value) onSave(next);
  }
  return (
    <Input
      type="number"
      inputMode="numeric"
      min={0}
      max={TASK_ESTIMATE_MAX}
      value={text}
      disabled={disabled}
      aria-label="Estimate in story points"
      placeholder="Not estimated"
      className="w-44"
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  );
}

function TaskBody({
  task,
  onOpen,
  onClose,
}: {
  task: TaskDetailDto;
  onOpen: (id: string | null) => void;
  onClose: () => void;
}) {
  const { org, role, basePath } = useOrg();
  const me = useUser();
  const orgId = org.id;
  const { data: project } = useProject(orgId, task.projectId);
  const { data: members = [] } = useMembers(orgId);
  const { data: labels = [] } = useLabels(orgId, task.projectId);
  const { data: siblings } = useTasks(orgId, task.projectId, { limit: 200, includeSubtasks: true });
  const m = useTaskMutations(orgId);

  const archived = Boolean(project?.archivedAt);
  const canWrite = roleHasPermission(role, Permission.CONTENT_WRITE) && !archived;
  const isManager = roleHasPermission(role, Permission.PROJECT_MANAGE);
  const canDelete = canWrite && (isManager || task.createdBy.id === me.id);

  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description ?? '');
  const [newSubtask, setNewSubtask] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tab, setTab] = useState('comments');
  const [dependencyChoice, setDependencyChoice] = useState('');
  // If the task changes on the server (someone else edited it, shown live), follow it, but never
  // overwrite text this person is in the middle of typing.
  const [seenTitle, setSeenTitle] = useState(task.title);
  if (seenTitle !== task.title) {
    setSeenTitle(task.title);
    setTitle(syncDraft(title, seenTitle, task.title).draft);
  }
  const [seenDescription, setSeenDescription] = useState(task.description ?? '');
  const [descriptionConflict, setDescriptionConflict] = useState(false);
  if (seenDescription !== (task.description ?? '')) {
    const synced = syncDraft(description, seenDescription, task.description ?? '');
    setSeenDescription(task.description ?? '');
    setDescription(synced.draft);
    if (synced.conflict) setDescriptionConflict(true);
  }
  const othersViewing = useOthersHere().filter((u) => u.taskId === task.id);

  const save = (input: Parameters<typeof m.update.mutate>[0]) =>
    m.update.mutate(input, { onError: toastError });
  const descriptionDirty = description !== (task.description ?? '');
  if (descriptionConflict && !descriptionDirty) setDescriptionConflict(false);
  const assigneeIds = task.assignees.map((a) => a.id);
  const labelIds = task.labels.map((l) => l.id);
  const dependencyCandidates = (siblings?.items ?? []).filter(
    (t) => t.id !== task.id && !task.blockedBy.some((d) => d.id === t.id),
  );

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="space-y-1 border-b px-6 pt-6 pb-4">
        <p className="text-muted-foreground flex items-center gap-2 text-xs font-medium">
          {task.key} · {task.projectName}
          {task.parentTaskId && (
            <button className="text-primary underline" onClick={() => onOpen(task.parentTaskId)}>
              Open parent task
            </button>
          )}
        </p>
        {othersViewing.length > 0 && (
          <p role="status" className="text-sm text-sky-700">
            {othersViewing.map((u) => u.name).join(', ')}{' '}
            {othersViewing.length === 1 ? 'is' : 'are'} also viewing this task
          </p>
        )}
        <SheetTitle className="sr-only">{task.title}</SheetTitle>
        <SheetDescription className="sr-only">Task details</SheetDescription>
        <Input
          value={title}
          disabled={!canWrite}
          aria-label="Task title"
          className="h-auto border-transparent px-0 text-xl font-semibold shadow-none focus-visible:border-input focus-visible:px-3"
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => {
            const next = title.trim();
            if (!next) return setTitle(task.title);
            if (next !== task.title) save({ id: task.id, title: next });
          }}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        />
        {task.blocked && (
          <p className="text-sm text-amber-700">
            Blocked: waiting on{' '}
            {task.blockedBy
              .filter((d) => d.status !== 'COMPLETED' && d.status !== 'CANCELLED')
              .map((d) => d.key)
              .join(', ')}
          </p>
        )}
        {!canWrite && (
          <p className="text-muted-foreground text-xs">
            Read-only{archived ? ' (project archived)' : ''}.
          </p>
        )}
      </div>

      <div className="space-y-5 px-6 py-4">
        <div>
          <Field label="Status">
            <Select
              value={task.status}
              disabled={!canWrite}
              onValueChange={(v) => save({ id: task.id, status: v as TaskStatus })}
            >
              <SelectTrigger className="w-44" aria-label="Status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TASK_STATUSES.map((s) => (
                  <SelectItem key={s} value={s}>
                    {STATUS_LABELS[s]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Priority">
            <Select
              value={task.priority}
              disabled={!canWrite}
              onValueChange={(v) => save({ id: task.id, priority: v as TaskPriority })}
            >
              <SelectTrigger className="w-44" aria-label="Priority">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TASK_PRIORITIES.map((p) => (
                  <SelectItem key={p} value={p}>
                    {PRIORITY_LABELS[p]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Due date">
            <div className="flex items-center gap-2">
              <Input
                type="date"
                value={task.dueDate ?? ''}
                disabled={!canWrite}
                aria-label="Due date"
                className="w-44"
                onChange={(e) => save({ id: task.id, dueDate: e.target.value || null })}
              />
              {task.dueDate && canWrite && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => save({ id: task.id, dueDate: null })}
                >
                  Clear
                </Button>
              )}
            </div>
          </Field>
          <Field label="Estimate">
            <EstimateField
              key={task.estimate ?? 'none'}
              value={task.estimate}
              disabled={!canWrite}
              onSave={(estimate) => save({ id: task.id, estimate })}
            />
          </Field>
          <Field label="Sprint">
            {task.sprint ? (
              <Link
                to={`${basePath}/sprints/${task.sprint.id}`}
                className="text-primary text-sm underline-offset-4 hover:underline"
              >
                {task.sprint.name}
              </Link>
            ) : (
              <span className="text-muted-foreground text-sm">Not in a sprint</span>
            )}
          </Field>
          <Field label="Assignees">
            <div className="flex flex-wrap items-center gap-2">
              <AssigneeStack users={task.assignees} max={6} />
              {task.assignees.length === 0 && (
                <span className="text-muted-foreground text-sm">Unassigned</span>
              )}
              {canWrite && (
                <Popover>
                  <PopoverTrigger asChild>
                    <Button variant="outline" size="sm">
                      <UserPlus /> Assign
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-64 p-2">
                    <ul className="max-h-60 space-y-1 overflow-y-auto" aria-label="Assignees">
                      {members.map((mem) => {
                        const checked = assigneeIds.includes(mem.userId);
                        return (
                          <li key={mem.userId}>
                            <label className="hover:bg-muted flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm">
                              <Checkbox
                                checked={checked}
                                onCheckedChange={() =>
                                  m.setAssignees.mutate(
                                    {
                                      id: task.id,
                                      userIds: checked
                                        ? assigneeIds.filter((id) => id !== mem.userId)
                                        : [...assigneeIds, mem.userId],
                                    },
                                    { onError: toastError },
                                  )
                                }
                              />
                              <span className="truncate">{mem.name}</span>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  </PopoverContent>
                </Popover>
              )}
            </div>
          </Field>
          <Field label="Labels">
            <div className="flex flex-wrap items-center gap-1.5">
              {task.labels.map((l) => (
                <LabelChip key={l.id} label={l} />
              ))}
              {task.labels.length === 0 && (
                <span className="text-muted-foreground text-sm">None</span>
              )}
              {canWrite && labels.length > 0 && (
                <Popover>
                  <PopoverTrigger asChild>
                    <Button variant="outline" size="sm">
                      <Tag /> Labels
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-56 p-2">
                    <ul className="max-h-60 space-y-1 overflow-y-auto" aria-label="Labels">
                      {labels.map((l) => {
                        const checked = labelIds.includes(l.id);
                        return (
                          <li key={l.id}>
                            <label className="hover:bg-muted flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm">
                              <Checkbox
                                checked={checked}
                                onCheckedChange={() =>
                                  m.setLabels.mutate(
                                    {
                                      id: task.id,
                                      labelIds: checked
                                        ? labelIds.filter((id) => id !== l.id)
                                        : [...labelIds, l.id],
                                    },
                                    { onError: toastError },
                                  )
                                }
                              />
                              <LabelChip label={l} />
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  </PopoverContent>
                </Popover>
              )}
            </div>
          </Field>
        </div>

        <section aria-label="Description">
          <h3 className="mb-1.5 text-sm font-medium">Description</h3>
          <Textarea
            value={description}
            disabled={!canWrite}
            rows={5}
            placeholder={canWrite ? 'Add more detail…' : 'No description'}
            onChange={(e) => setDescription(e.target.value)}
          />
          {descriptionDirty && descriptionConflict && (
            <p role="alert" className="mt-2 text-sm text-amber-700">
              Someone else changed this description while you were editing. Saving will replace
              their change; Cancel shows theirs.
            </p>
          )}
          {descriptionDirty && canWrite && (
            <div className="mt-2 flex gap-2">
              <Button
                size="sm"
                disabled={m.update.isPending}
                onClick={() => save({ id: task.id, description })}
              >
                Save description
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDescription(task.description ?? '')}
              >
                Cancel
              </Button>
            </div>
          )}
        </section>

        <AiSummaryPanel key={task.id} kind="task" id={task.id} inline />

        {!task.parentTaskId && (
          <section aria-label="Subtasks">
            <h3 className="mb-1.5 text-sm font-medium">
              Subtasks{' '}
              {task.subtaskCount > 0 && (
                <span className="text-muted-foreground font-normal">
                  ({task.subtasksCompleted}/{task.subtaskCount} done)
                </span>
              )}
            </h3>
            <ul className="space-y-1">
              {task.subtasks.map((s) => (
                <li key={s.id} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={s.status === 'COMPLETED'}
                    disabled={!canWrite}
                    aria-label={`Mark ${s.title} as ${s.status === 'COMPLETED' ? 'not done' : 'done'}`}
                    onCheckedChange={(v) => save({ id: s.id, status: v ? 'COMPLETED' : 'TODO' })}
                  />
                  <button
                    className="min-w-0 flex-1 truncate text-left hover:underline"
                    onClick={() => onOpen(s.id)}
                  >
                    <span className="text-muted-foreground mr-1.5 text-xs">{s.key}</span>
                    {s.title}
                  </button>
                  <StatusBadge status={s.status} />
                </li>
              ))}
            </ul>
            {canWrite && (
              <Input
                className="mt-2"
                value={newSubtask}
                placeholder="Add a subtask, then Enter"
                aria-label="New subtask"
                onChange={(e) => setNewSubtask(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || !newSubtask.trim()) return;
                  m.create.mutate(
                    { projectId: task.projectId, title: newSubtask.trim(), parentTaskId: task.id },
                    { onSuccess: () => setNewSubtask(''), onError: toastError },
                  );
                }}
              />
            )}
          </section>
        )}

        <section aria-label="Dependencies">
          <h3 className="mb-1.5 text-sm font-medium">Dependencies</h3>
          {task.blockedBy.length === 0 && task.blocking.length === 0 && (
            <p className="text-muted-foreground text-sm">None.</p>
          )}
          {task.blockedBy.length > 0 && (
            <>
              <p className="text-muted-foreground text-xs">Blocked by</p>
              <ul className="mb-2 space-y-1">
                {task.blockedBy.map((d) => (
                  <li key={d.id} className="flex items-center gap-2 text-sm">
                    <Link2 className="text-muted-foreground size-3.5" aria-hidden />
                    <button
                      className="min-w-0 flex-1 truncate text-left hover:underline"
                      onClick={() => onOpen(d.id)}
                    >
                      <span className="text-muted-foreground mr-1.5 text-xs">{d.key}</span>
                      {d.title}
                    </button>
                    <StatusBadge status={d.status} />
                    {canWrite && (
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove dependency on ${d.key}`}
                        onClick={() =>
                          m.removeDependency.mutate(
                            { id: task.id, dependsOnTaskId: d.id },
                            { onError: toastError },
                          )
                        }
                      >
                        <X />
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
          {task.blocking.length > 0 && (
            <>
              <p className="text-muted-foreground text-xs">Blocking</p>
              <ul className="mb-2 space-y-1">
                {task.blocking.map((d) => (
                  <li key={d.id} className="flex items-center gap-2 text-sm">
                    <button
                      className="min-w-0 flex-1 truncate text-left hover:underline"
                      onClick={() => onOpen(d.id)}
                    >
                      <span className="text-muted-foreground mr-1.5 text-xs">{d.key}</span>
                      {d.title}
                    </button>
                    <StatusBadge status={d.status} />
                  </li>
                ))}
              </ul>
            </>
          )}
          {canWrite && dependencyCandidates.length > 0 && (
            <Select
              value={dependencyChoice}
              onValueChange={(v) => {
                setDependencyChoice('');
                m.addDependency.mutate(
                  { id: task.id, dependsOnTaskId: v },
                  { onError: toastError },
                );
              }}
            >
              <SelectTrigger className="w-full" aria-label="Add a blocking task">
                <SelectValue placeholder="Add a task this one is blocked by…" />
              </SelectTrigger>
              <SelectContent>
                {dependencyCandidates.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.key} — {t.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </section>

        <GitHubLinksSection links={task.githubLinks} />

        <AttachmentsSection
          orgId={orgId}
          taskId={task.id}
          attachments={task.attachments}
          canWrite={canWrite}
          isManager={isManager}
          currentUserId={me.id}
        />

        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="comments">Comments ({task.commentCount})</TabsTrigger>
            <TabsTrigger value="history">History</TabsTrigger>
          </TabsList>
          <TabsContent value="comments" className="pt-3">
            <CommentsPanel
              orgId={orgId}
              taskId={task.id}
              canWrite={canWrite}
              canModerate={isManager}
            />
          </TabsContent>
          <TabsContent value="history" className="pt-3">
            <HistoryPanel orgId={orgId} taskId={task.id} active={tab === 'history'} />
          </TabsContent>
        </Tabs>

        <div className="text-muted-foreground flex items-center justify-between border-t pt-3 text-xs">
          <span>
            Created by {task.createdBy.name} · {relativeTime(task.createdAt)}
          </span>
          {canDelete && (
            <Button
              variant="ghost"
              size="sm"
              className="text-destructive"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 /> Delete task
            </Button>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${task.key}?`}
        description={
          task.subtaskCount > 0
            ? `This deletes the task, its ${task.subtaskCount} subtask(s) and all comments. It cannot be undone.`
            : 'This deletes the task and its comments. It cannot be undone.'
        }
        confirmLabel="Delete task"
        destructive
        pending={m.remove.isPending}
        onConfirm={() =>
          m.remove.mutate(task.id, {
            onSuccess: () => {
              setConfirmDelete(false);
              toast.success(`${task.key} deleted`);
              onClose();
            },
            onError: toastError,
          })
        }
      />
    </div>
  );
}

/** The task detail drawer. Open it by putting ?task=<id> in the address (the views do this on click). */
export function TaskSheet({
  taskId,
  onOpen,
}: {
  taskId: string | null;
  onOpen: (id: string | null) => void;
}) {
  const { org } = useOrg();
  const { data: task, isPending, isError } = useTask(org.id, taskId);

  return (
    <Sheet open={Boolean(taskId)} onOpenChange={(open) => !open && onOpen(null)}>
      <SheetContent side="right" className="w-full gap-0 p-0 sm:max-w-xl">
        {isPending ? (
          <div className="space-y-3 p-6">
            <SheetTitle className="sr-only">Loading task</SheetTitle>
            <SheetDescription className="sr-only">Loading</SheetDescription>
            <Skeleton className="h-8 w-2/3" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : isError || !task ? (
          <div className="p-6">
            <SheetTitle>Task not found</SheetTitle>
            <SheetDescription>
              It may have been deleted, or you may not have access.
            </SheetDescription>
          </div>
        ) : (
          <TaskBody key={task.id} task={task} onOpen={onOpen} onClose={() => onOpen(null)} />
        )}
      </SheetContent>
    </Sheet>
  );
}
