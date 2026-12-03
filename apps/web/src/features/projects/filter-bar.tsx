import { TASK_PRIORITIES, TASK_STATUSES, type LabelDto, type MemberDto } from '@worksync/shared';
import { Search, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { PRIORITY_LABELS, STATUS_LABELS } from '@/lib/task-meta';
import { cn } from '@/lib/utils';
import type { FilterState } from './use-task-filters';

const ALL = 'all'; // Radix Select cannot use an empty string as a value

interface Props {
  state: FilterState;
  onChange: (patch: Partial<FilterState>) => void;
  onClear: () => void;
  active: boolean;
  members: MemberDto[];
  labels: LabelDto[];
  /** Show the status filter (the board already splits by status, so it hides it). */
  showStatus?: boolean;
  /** Hide the "Assignee: Me" style options when the page is already "my tasks". */
  showAssignee?: boolean;
}

/** Search + filters shared by the board, list and My Tasks. Everything is stored in the address bar. */
export function FilterBar({
  state,
  onChange,
  onClear,
  active,
  members,
  labels,
  showStatus = false,
  showAssignee = true,
}: Props) {
  // Typing updates the address after a short pause, so every keystroke is not a server request.
  const [text, setText] = useState(state.q);
  // If the address changes the search (for example "Clear"), show the new text. Updating state
  // while rendering, guarded by a comparison, is React's recommended way to follow a prop.
  const [seenQ, setSeenQ] = useState(state.q);
  if (seenQ !== state.q) {
    setSeenQ(state.q);
    setText(state.q);
  }
  useEffect(() => {
    if (text === state.q) return;
    const timer = setTimeout(() => onChange({ q: text }), 300);
    return () => clearTimeout(timer);
  }, [text, state.q, onChange]);

  return (
    <div className="mb-4 flex flex-wrap items-center gap-2" role="search" aria-label="Filter tasks">
      <div className="relative min-w-52 flex-1 sm:max-w-xs">
        <Search
          className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
          aria-hidden
        />
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Search tasks or keys like PT-12"
          aria-label="Search tasks"
          className="pl-9"
        />
      </div>

      {showStatus && (
        <Select
          value={state.status[0] ?? ALL}
          onValueChange={(v) => onChange({ status: v === ALL ? [] : [v] })}
        >
          <SelectTrigger className="w-36" aria-label="Filter by status">
            <SelectValue placeholder="Status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any status</SelectItem>
            {TASK_STATUSES.map((s) => (
              <SelectItem key={s} value={s}>
                {STATUS_LABELS[s]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      <Select
        value={state.priority[0] ?? ALL}
        onValueChange={(v) => onChange({ priority: v === ALL ? [] : [v] })}
      >
        <SelectTrigger className="w-36" aria-label="Filter by priority">
          <SelectValue placeholder="Priority" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>Any priority</SelectItem>
          {TASK_PRIORITIES.map((p) => (
            <SelectItem key={p} value={p}>
              {PRIORITY_LABELS[p]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {showAssignee && (
        <Select
          value={state.assignee || ALL}
          onValueChange={(v) => onChange({ assignee: v === ALL ? '' : v })}
        >
          <SelectTrigger className="w-40" aria-label="Filter by assignee">
            <SelectValue placeholder="Assignee" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Anyone</SelectItem>
            <SelectItem value="me">Assigned to me</SelectItem>
            <SelectItem value="unassigned">Unassigned</SelectItem>
            {members.map((m) => (
              <SelectItem key={m.userId} value={m.userId}>
                {m.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      {labels.length > 0 && (
        <Select
          value={state.label || ALL}
          onValueChange={(v) => onChange({ label: v === ALL ? '' : v })}
        >
          <SelectTrigger className="w-36" aria-label="Filter by label">
            <SelectValue placeholder="Label" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any label</SelectItem>
            {labels.map((l) => (
              <SelectItem key={l.id} value={l.id}>
                {l.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      <Button
        type="button"
        variant={state.overdue ? 'default' : 'outline'}
        size="sm"
        aria-pressed={state.overdue}
        onClick={() => onChange({ overdue: !state.overdue })}
        className={cn(!state.overdue && 'text-muted-foreground')}
      >
        Overdue
      </Button>

      {active && (
        <Button type="button" variant="ghost" size="sm" onClick={onClear}>
          <X /> Clear
        </Button>
      )}
    </div>
  );
}
