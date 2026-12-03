import type { SprintDto } from '@worksync/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { toastError } from '@/lib/toast-error';
import { carryOverChoices } from './sprint-logic';
import { useSprintMutations, useSprints } from './use-sprints';

const BACKLOG = 'backlog';

/**
 * Completing is final: the report is frozen. The person must say what happens to unfinished
 * work, so nothing silently disappears.
 */
export function CompleteSprintDialog({
  open,
  onOpenChange,
  orgId,
  sprint,
  unfinished,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgId: string;
  sprint: SprintDto;
  unfinished: number;
  onDone: () => void;
}) {
  const { complete } = useSprintMutations(orgId);
  const { data: all = [] } = useSprints(
    orgId,
    { workspaceId: sprint.workspaceId, status: 'PLANNED' },
    open,
  );
  const choices = carryOverChoices(all, sprint);
  const [target, setTarget] = useState(BACKLOG);

  function confirm() {
    complete.mutate(
      { id: sprint.id, carryOverTo: target === BACKLOG ? null : target },
      {
        onSuccess: () => {
          toast.success(`Sprint “${sprint.name}” completed`);
          onOpenChange(false);
          onDone();
        },
        onError: toastError,
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !complete.isPending && onOpenChange(o)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Complete “{sprint.name}”?</DialogTitle>
          <DialogDescription>
            This saves a report that can no longer be changed.{' '}
            {unfinished === 0
              ? 'All tasks are finished.'
              : `${unfinished} unfinished ${unfinished === 1 ? 'task' : 'tasks'} keep their status and move on as chosen below.`}
          </DialogDescription>
        </DialogHeader>
        {unfinished > 0 && (
          <div className="space-y-1.5">
            <Label htmlFor="carry-over">Unfinished work goes to</Label>
            <Select value={target} onValueChange={setTarget}>
              <SelectTrigger id="carry-over" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={BACKLOG}>The backlog (no sprint)</SelectItem>
                {choices.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name} (planned)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {choices.length === 0 && (
              <p className="text-muted-foreground text-sm">
                Create a planned sprint first if you want to carry the work into it.
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={complete.isPending}>
            Cancel
          </Button>
          <Button onClick={confirm} disabled={complete.isPending}>
            {complete.isPending && <Loader2 className="animate-spin" aria-hidden />} Complete sprint
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
