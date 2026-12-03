import type { SprintDto, TaskSummaryDto } from '@worksync/shared';
import { Loader2, Minus, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { PriorityBadge, StatusBadge } from '@/features/projects/task-parts';
import { useTasks } from '@/features/projects/use-projects';
import { toastError } from '@/lib/toast-error';
import { useSprintMutations } from './use-sprints';

const OPEN_STATUSES = ['BACKLOG', 'TODO', 'IN_PROGRESS', 'IN_REVIEW'];

function TaskLine({ task, onOpen }: { task: TaskSummaryDto; onOpen: (id: string) => void }) {
  return (
    <button type="button" onClick={() => onOpen(task.id)} className="min-w-0 flex-1 text-left">
      <span className="text-muted-foreground mr-2 text-xs font-medium">{task.key}</span>
      <span className="text-sm">{task.title}</span>
      <span className="mt-1 flex flex-wrap items-center gap-2">
        <StatusBadge status={task.status} />
        <PriorityBadge priority={task.priority} />
        <span className="text-muted-foreground text-xs">{task.projectName}</span>
        {task.estimate !== null && (
          <span className="text-muted-foreground text-xs">{task.estimate} pts</span>
        )}
      </span>
    </button>
  );
}

/**
 * Plan a sprint: tasks already in it on the left, the backlog of the workspace (tasks in no
 * open sprint) on the right. Adding a task never changes its status.
 */
export function SprintPlanning({
  orgId,
  sprint,
  canManage,
  onOpen,
}: {
  orgId: string;
  sprint: SprintDto;
  canManage: boolean;
  onOpen: (id: string) => void;
}) {
  const { addTasks, removeTask } = useSprintMutations(orgId);
  const [q, setQ] = useState('');
  const [showFinished, setShowFinished] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const inSprint = useTasks(orgId, undefined, { sprintId: sprint.id, limit: 200 });
  const backlog = useTasks(orgId, undefined, {
    workspaceId: sprint.workspaceId,
    sprintId: 'none',
    q: q || undefined,
    status: showFinished ? undefined : OPEN_STATUSES,
    limit: 100,
  });
  const points = (inSprint.data?.items ?? []).reduce((a, t) => a + (t.estimate ?? 0), 0);
  const items = backlog.data?.items ?? [];
  const toggle = (id: string) =>
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  function addPicked() {
    addTasks.mutate(
      { id: sprint.id, taskIds: picked },
      {
        onSuccess: (r) => {
          toast.success(`${r.added} ${r.added === 1 ? 'task' : 'tasks'} added`);
          setPicked([]);
        },
        onError: toastError,
      },
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            In this sprint{' '}
            <span className="text-muted-foreground text-sm font-normal">
              · {inSprint.data?.total ?? 0} tasks{points > 0 && `, ${points} pts`}
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {inSprint.isPending ? (
            <Skeleton className="h-24 w-full" />
          ) : (inSprint.data?.items.length ?? 0) === 0 ? (
            <p className="text-muted-foreground text-sm">
              Nothing planned yet. Pick tasks from the backlog.
            </p>
          ) : (
            <ul className="divide-y" aria-label="Tasks in this sprint">
              {inSprint.data!.items.map((t) => (
                <li key={t.id} className="flex items-start gap-2 py-2.5">
                  <TaskLine task={t} onOpen={onOpen} />
                  {canManage && (
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove ${t.key} from the sprint`}
                      disabled={removeTask.isPending}
                      onClick={() =>
                        removeTask.mutate({ id: sprint.id, taskId: t.id }, { onError: toastError })
                      }
                    >
                      <Minus />
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Backlog</CardTitle>
          <p className="text-muted-foreground text-sm">
            Tasks of this workspace that are in no open sprint. Their status stays as it is.
          </p>
        </CardHeader>
        <CardContent>
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <div className="relative min-w-40 flex-1">
              <Search
                className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
                aria-hidden
              />
              <Input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search the backlog"
                aria-label="Search the backlog"
                className="pl-9"
              />
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={showFinished}
                onCheckedChange={(c) => setShowFinished(c === true)}
              />
              Show finished
            </label>
          </div>
          {backlog.isPending ? (
            <Skeleton className="h-24 w-full" />
          ) : items.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {q ? 'No tasks match.' : 'The backlog is empty.'}
            </p>
          ) : (
            <ul className="divide-y" aria-label="Backlog tasks">
              {items.map((t) => (
                <li key={t.id} className="flex items-start gap-3 py-2.5">
                  {canManage && (
                    <Checkbox
                      className="mt-1"
                      checked={picked.includes(t.id)}
                      onCheckedChange={() => toggle(t.id)}
                      aria-label={`Select ${t.key}`}
                    />
                  )}
                  <TaskLine task={t} onOpen={onOpen} />
                </li>
              ))}
            </ul>
          )}
          {canManage && (
            <div className="mt-4 flex items-center justify-between gap-2">
              <span className="text-muted-foreground text-sm">{picked.length} selected</span>
              <Button onClick={addPicked} disabled={picked.length === 0 || addTasks.isPending}>
                {addTasks.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <Plus />}{' '}
                Add to sprint
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
