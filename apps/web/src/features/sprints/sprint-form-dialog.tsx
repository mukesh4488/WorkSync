import { SPRINT_GOAL_MAX, SPRINT_NAME_MAX, todayIso, type SprintDto } from '@worksync/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Field } from '@/components/forms/field';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '@/lib/api';
import { useSprintMutations } from './use-sprints';

const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Create a sprint (no `sprint`), or edit one. Everything is checked again by the server. */
export function SprintFormDialog({
  open,
  onOpenChange,
  orgId,
  workspaceId,
  workspaceName,
  sprint,
  suggestedName,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgId: string;
  workspaceId: string;
  workspaceName: string;
  sprint?: SprintDto;
  suggestedName?: string;
  onSaved?: (sprint: SprintDto) => void;
}) {
  const { create, update } = useSprintMutations(orgId);
  const today = todayIso();
  const [name, setName] = useState(sprint?.name ?? suggestedName ?? '');
  const [goal, setGoal] = useState(sprint?.goal ?? '');
  const [startDate, setStartDate] = useState(sprint?.startDate ?? today);
  const [endDate, setEndDate] = useState(sprint?.endDate ?? addDays(today, 13));
  const [error, setError] = useState<string | null>(null);
  const pending = create.isPending || update.isPending;
  const datesOk = Boolean(startDate) && Boolean(endDate) && endDate >= startDate;

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    const values = { name, goal: goal.trim() || null, startDate, endDate };
    const handlers = {
      onSuccess: (saved: SprintDto) => {
        toast.success(sprint ? 'Sprint updated' : `Sprint “${saved.name}” created`);
        onOpenChange(false);
        onSaved?.(saved);
      },
      onError: (e: unknown) =>
        setError(
          e instanceof ApiError
            ? e.details?.map((d) => d.message).join(' ') || e.message
            : 'Something went wrong.',
        ),
    };
    if (sprint) update.mutate({ id: sprint.id, ...values }, handlers);
    else create.mutate({ workspaceId, ...values }, handlers);
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !pending && onOpenChange(o)}>
      <DialogContent>
        <form onSubmit={submit} className="space-y-4" noValidate>
          <DialogHeader>
            <DialogTitle>{sprint ? 'Edit sprint' : 'New sprint'}</DialogTitle>
            <DialogDescription>
              {sprint
                ? 'Change the name, goal or dates.'
                : `A time-boxed plan for the workspace “${workspaceName}”. It can hold tasks from any project in it.`}
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <Field
            label="Name"
            autoFocus
            value={name}
            maxLength={SPRINT_NAME_MAX}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="space-y-1.5">
            <Label htmlFor="sprint-goal">Goal (optional)</Label>
            <Textarea
              id="sprint-goal"
              rows={3}
              value={goal}
              maxLength={SPRINT_GOAL_MAX}
              onChange={(e) => setGoal(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field
              label="Start date"
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
            <Field
              label="End date"
              type="date"
              value={endDate}
              error={
                startDate && endDate && endDate < startDate
                  ? 'The end date cannot be before the start date.'
                  : undefined
              }
              onChange={(e) => setEndDate(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={pending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending || name.trim().length < 1 || !datesOk}>
              {pending && <Loader2 className="animate-spin" aria-hidden />}{' '}
              {sprint ? 'Save changes' : 'Create sprint'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
