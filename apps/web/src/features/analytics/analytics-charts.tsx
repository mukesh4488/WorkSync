import { AlertCircle, RefreshCw } from 'lucide-react';
import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api';
import { formatDay } from '@/lib/task-meta';
import { cn } from '@/lib/utils';

// ------------------------------------------------------------------ states

/** What the person should read when a report cannot be shown. Never a raw error. */
export function errorText(error: unknown, what: string): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return `You do not have access to ${what} in this organization.`;
    if (error.status === 404)
      return 'That workspace or project was not found. It may have been removed.';
  }
  return `Could not load ${what}.`;
}

export function ErrorBox({
  error,
  what,
  onRetry,
}: {
  error: unknown;
  what: string;
  onRetry: () => void;
}) {
  const forbidden = error instanceof ApiError && error.status === 403;
  return (
    <div
      role="alert"
      className="border-destructive/40 bg-destructive/5 flex flex-wrap items-center gap-3 rounded-lg border p-4 text-sm"
    >
      <AlertCircle className="text-destructive size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">{errorText(error, what)}</p>
      {!forbidden && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          <RefreshCw className="size-3.5" aria-hidden /> Retry
        </Button>
      )}
    </div>
  );
}

export function LoadingBox({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-24 rounded-xl" />
        ))}
      </div>
      <Skeleton className="h-48 rounded-xl" />
    </div>
  );
}

/** Loading, error (with retry) or the data. While newer data loads, the old data stays, dimmed. */
export function QueryBoundary<T>({
  query,
  what,
  children,
}: {
  query: {
    data: T | undefined;
    isError: boolean;
    isFetching: boolean;
    isPlaceholderData: boolean;
    error: unknown;
    refetch: () => unknown;
  };
  what: string;
  children: (data: T) => ReactNode;
}) {
  if (query.isError && !query.data)
    return <ErrorBox error={query.error} what={what} onRetry={() => void query.refetch()} />;
  if (!query.data) return <LoadingBox label={`Loading ${what}`} />;
  return (
    <div
      aria-busy={query.isFetching}
      className={cn('space-y-4', query.isPlaceholderData && query.isFetching && 'opacity-60')}
    >
      {query.isError && (
        <ErrorBox error={query.error} what={what} onRetry={() => void query.refetch()} />
      )}
      {children(query.data)}
    </div>
  );
}

// ------------------------------------------------------------------ cards

export function ChartCard({
  title,
  note,
  children,
  className,
}: {
  title: string;
  /** Says what the numbers are (for example "Snapshot: ignores the date range"). */
  note?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Card className={className}>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">{title}</CardTitle>
        {note && <p className="text-muted-foreground text-xs">{note}</p>}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

/**
 * One number. A null value shows a dash and the reason, so a missing number is never mistaken
 * for zero.
 */
export function StatCard({
  label,
  value,
  whenNull,
  hint,
  tone,
}: {
  label: string;
  value: string | number | null;
  /** Why there is no number (shown instead of the hint when the value is null). */
  whenNull?: string;
  hint?: string;
  tone?: 'default' | 'danger' | 'good';
}) {
  const none = value === null;
  return (
    <div className="bg-card rounded-xl border p-4">
      <dt className="text-muted-foreground text-xs font-medium">{label}</dt>
      <dd
        className={cn(
          'mt-1 text-2xl font-semibold tabular-nums',
          tone === 'danger' && !none && 'text-destructive',
          tone === 'good' && !none && 'text-emerald-600 dark:text-emerald-400',
        )}
      >
        {none ? '—' : value}
      </dd>
      {(none ? whenNull : hint) && (
        <p className="text-muted-foreground mt-1 text-xs">{none ? whenNull : hint}</p>
      )}
    </div>
  );
}

export function StatGrid({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label}>
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">{children}</dl>
    </section>
  );
}

export function EmptyNote({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground py-6 text-center text-sm">{children}</p>;
}

// ------------------------------------------------------------------ bars

export interface BarItem {
  key: string;
  label: string;
  value: number;
  /** When set, the bar is a filled part of this total (for example 3 of 5). */
  total?: number;
  /** Extra words after the number, also used for the hover text. */
  detail?: string;
  className?: string;
}

/**
 * Horizontal bars as a list: every row says its label and number in text, so the chart needs no
 * colour or pointer to be understood. The hover text repeats the exact numbers.
 */
export function BarList({
  items,
  ariaLabel,
  unit = '',
}: {
  items: BarItem[];
  ariaLabel: string;
  unit?: string;
}) {
  const max = Math.max(1, ...items.map((i) => i.total ?? i.value));
  return (
    <ul aria-label={ariaLabel} className="space-y-2.5">
      {items.map((i) => {
        const whole = i.total ?? i.value;
        const numbers = `${i.value}${i.total !== undefined ? ` of ${i.total}` : ''}${unit}`;
        return (
          <li key={i.key} title={`${i.label}: ${numbers}${i.detail ? ` (${i.detail})` : ''}`}>
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="min-w-0 truncate">{i.label}</span>
              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                {numbers}
                {i.detail ? ` · ${i.detail}` : ''}
              </span>
            </div>
            <div
              className="bg-muted mt-1 h-2 overflow-hidden rounded-full"
              style={{ width: `${Math.max(2, (whole / max) * 100)}%` }}
              aria-hidden
            >
              <div
                className={cn('h-full rounded-full', i.className ?? 'bg-primary')}
                style={{ width: whole === 0 ? '0%' : `${(i.value / whole) * 100}%` }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// ------------------------------------------------------------------ trend

export interface TrendSeries<P> {
  key: string;
  label: string;
  /** A Tailwind text colour class (the line and its legend use currentColor). */
  className: string;
  pick: (point: P) => number;
}

const W = 640;
const H = 220;
const PAD = { left: 36, right: 12, top: 12, bottom: 26 };

/**
 * A daily trend as plain SVG lines. A day with nothing is a real point at 0. Hover or the arrow
 * keys show the exact numbers of one day; a hidden table and a text summary carry the same data
 * for screen readers. When nothing happened at all, it says so instead of drawing a flat line.
 */
export function TrendChart<P extends { date: string }>({
  points,
  series,
  ariaLabel,
  emptyText,
}: {
  points: P[];
  series: TrendSeries<P>[];
  ariaLabel: string;
  emptyText: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const totals = series.map((s) => points.reduce((a, p) => a + s.pick(p), 0));
  if (points.length === 0 || totals.every((t) => t === 0))
    return <EmptyNote>{emptyText}</EmptyNote>;

  const max = Math.max(1, ...points.flatMap((p) => series.map((s) => s.pick(p))));
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const x = (i: number) =>
    PAD.left + (points.length === 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => PAD.top + innerH - (v / max) * innerH;
  const ticks = [...new Set([0, 0.5, 1].map((f) => Math.round(max * f)))];
  const labelEvery = Math.max(1, Math.ceil(points.length / 7));
  const summary = `${ariaLabel}. ${formatDay(points[0]!.date)} to ${formatDay(points[points.length - 1]!.date)}. ${series
    .map((s, i) => `${totals[i]} ${s.label.toLowerCase()}`)
    .join(', ')}.`;
  const at = active === null ? null : points[active]!;
  const describe = (p: P) =>
    `${formatDay(p.date)}: ${series.map((s) => `${s.pick(p)} ${s.label.toLowerCase()}`).join(', ')}`;

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowRight') setActive((a) => Math.min(points.length - 1, (a ?? -1) + 1));
    else if (e.key === 'ArrowLeft') setActive((a) => Math.max(0, (a ?? points.length) - 1));
    else if (e.key === 'Escape') setActive(null);
    else return;
    e.preventDefault();
  };

  return (
    <figure className="m-0">
      <div
        tabIndex={0}
        role="group"
        aria-label={`${ariaLabel}: use the left and right arrow keys to read each day`}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
        className="focus-visible:ring-ring relative rounded-md focus-visible:ring-2 focus-visible:outline-none"
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={summary}
          className="text-muted-foreground h-auto w-full"
          onMouseLeave={() => setActive(null)}
          onMouseMove={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            const px = ((e.clientX - box.left) / box.width) * W;
            const i = Math.round(((px - PAD.left) / innerW) * (points.length - 1));
            setActive(Math.max(0, Math.min(points.length - 1, points.length === 1 ? 0 : i)));
          }}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line
                x1={PAD.left}
                x2={W - PAD.right}
                y1={y(t)}
                y2={y(t)}
                stroke="currentColor"
                strokeOpacity={0.15}
              />
              <text
                x={PAD.left - 6}
                y={y(t) + 4}
                textAnchor="end"
                fontSize="11"
                fill="currentColor"
              >
                {t}
              </text>
            </g>
          ))}
          {points.map((p, i) =>
            i % labelEvery === 0 ? (
              <text
                key={p.date}
                x={x(i)}
                y={H - 8}
                textAnchor="middle"
                fontSize="11"
                fill="currentColor"
              >
                {p.date.slice(5)}
              </text>
            ) : null,
          )}
          {series.map((s) => (
            <path
              key={s.key}
              d={points
                .map(
                  (p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(s.pick(p)).toFixed(1)}`,
                )
                .join('')}
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              className={s.className}
            />
          ))}
          {active !== null && (
            <g>
              <line
                x1={x(active)}
                x2={x(active)}
                y1={PAD.top}
                y2={H - PAD.bottom}
                stroke="currentColor"
                strokeOpacity={0.4}
              />
              {series.map((s) => (
                <circle
                  key={s.key}
                  cx={x(active)}
                  cy={y(s.pick(points[active]!))}
                  r={4}
                  fill="currentColor"
                  className={s.className}
                />
              ))}
            </g>
          )}
        </svg>
        {at && (
          <div
            role="tooltip"
            className="bg-popover text-popover-foreground pointer-events-none absolute top-1 right-2 rounded-md border px-2 py-1 text-xs shadow-sm"
          >
            <p className="font-medium">{formatDay(at.date)}</p>
            {series.map((s) => (
              <p key={s.key} className="tabular-nums">
                {s.label}: {s.pick(at)}
              </p>
            ))}
          </div>
        )}
      </div>
      <p className="sr-only" aria-live="polite">
        {at ? describe(at) : ''}
      </p>
      <figcaption className="text-muted-foreground mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {series.map((s, i) => (
          <span key={s.key}>
            <span
              className={cn('mr-1 inline-block h-0.5 w-4 bg-current align-middle', s.className)}
              aria-hidden
            />
            {s.label} ({totals[i]})
          </span>
        ))}
      </figcaption>
      <table className="sr-only">
        <caption>{ariaLabel} data</caption>
        <thead>
          <tr>
            <th>Day</th>
            {series.map((s) => (
              <th key={s.key}>{s.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.date}>
              <td>{p.date}</td>
              {series.map((s) => (
                <td key={s.key}>{s.pick(p)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
