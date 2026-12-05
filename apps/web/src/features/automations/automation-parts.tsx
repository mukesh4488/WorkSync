import type { WorkflowDto, WorkflowExecutionStatus, WorkflowStepStatus } from '@worksync/shared';
import { Ban, CheckCircle2, Circle, Clock, Loader2, MinusCircle, XCircle } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { EXECUTION_STATUS_LABELS, STEP_STATUS_LABELS } from './automation-meta';

/** Colour AND icon AND word, so status never depends on colour alone. */
const EXECUTION_STYLE: Record<WorkflowExecutionStatus, { cls: string; icon: ReactNode }> = {
  QUEUED: { cls: 'bg-slate-100 text-slate-700', icon: <Clock aria-hidden /> },
  RUNNING: { cls: 'bg-blue-50 text-blue-700', icon: <Loader2 aria-hidden /> },
  SUCCEEDED: { cls: 'bg-emerald-50 text-emerald-700', icon: <CheckCircle2 aria-hidden /> },
  FAILED: { cls: 'bg-red-50 text-red-700', icon: <XCircle aria-hidden /> },
  SKIPPED: { cls: 'bg-amber-50 text-amber-800', icon: <MinusCircle aria-hidden /> },
};

export function ExecutionStatusBadge({ status }: { status: WorkflowExecutionStatus }) {
  const s = EXECUTION_STYLE[status];
  return (
    <Badge variant="ghost" className={cn('border-transparent', s.cls)}>
      {s.icon}
      {EXECUTION_STATUS_LABELS[status]}
    </Badge>
  );
}

export type StepState = WorkflowStepStatus | 'PENDING' | 'NOT_RUN';

const STEP_STYLE: Record<StepState, { cls: string; icon: ReactNode }> = {
  SUCCEEDED: { cls: 'text-emerald-700', icon: <CheckCircle2 aria-hidden /> },
  FAILED: { cls: 'text-red-700', icon: <XCircle aria-hidden /> },
  SKIPPED: { cls: 'text-amber-800', icon: <MinusCircle aria-hidden /> },
  PENDING: { cls: 'text-slate-600', icon: <Circle aria-hidden /> },
  NOT_RUN: { cls: 'text-slate-500', icon: <Ban aria-hidden /> },
};

export function StepStatusLabel({ state }: { state: StepState }) {
  const s = STEP_STYLE[state];
  return (
    <span
      className={cn('inline-flex items-center gap-1 text-xs font-medium [&>svg]:size-3.5', s.cls)}
    >
      {s.icon}
      {STEP_STATUS_LABELS[state]}
    </span>
  );
}

/** Off / On / Archived. A switched-off workflow is also how a draft looks. */
export function WorkflowStateBadge({
  workflow,
}: {
  workflow: Pick<WorkflowDto, 'enabled' | 'archivedAt'>;
}) {
  if (workflow.archivedAt) return <Badge variant="outline">Archived</Badge>;
  return workflow.enabled ? (
    <Badge variant="ghost" className="bg-emerald-50 text-emerald-700">
      On
    </Badge>
  ) : (
    <Badge variant="secondary">Off</Badge>
  );
}

/** A labelled drop-down with an optional error line. */
export function Pick({
  label,
  value,
  onChange,
  options,
  placeholder = 'Choose…',
  error,
  disabled,
  className,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  placeholder?: string;
  error?: string;
  disabled?: boolean;
  className?: string;
}) {
  const errorId = useId();
  return (
    <div className={cn('space-y-1', className)}>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger
          aria-label={label}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          className="w-full"
        >
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <FieldError id={errorId} message={error} />
    </div>
  );
}

export function FieldError({ message, id }: { message?: string; id?: string }) {
  if (!message) return null;
  return (
    <p id={id} role="alert" className="text-destructive text-xs">
      {message}
    </p>
  );
}

export function LoadError({ what }: { what: string }) {
  return (
    <p role="alert" className="text-destructive text-sm">
      Could not load {what}. Please refresh the page and try again.
    </p>
  );
}
