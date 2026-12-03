import type { BurndownPoint } from '@worksync/shared';
import { formatDay } from '@/lib/task-meta';

const W = 640;
const H = 240;
const PAD = { left: 40, right: 16, top: 16, bottom: 28 };

/** Turns the points that happened into an SVG path; `null` days break the line. */
function path(
  points: BurndownPoint[],
  pick: (p: BurndownPoint) => number | null,
  x: (i: number) => number,
  y: (v: number) => number,
) {
  let d = '';
  points.forEach((p, i) => {
    const v = pick(p);
    if (v === null) return;
    d += `${d ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
  });
  return d;
}

/**
 * Burndown: work still open per day (solid) against an even pace (dashed). A faint line shows
 * the total scope, so added or removed work is visible. Drawn with plain SVG (no chart library).
 */
export function BurndownChart({
  points,
  unit,
}: {
  points: BurndownPoint[];
  unit: 'points' | 'tasks';
}) {
  if (points.length === 0) {
    return (
      <p className="text-muted-foreground text-sm">
        The burndown chart appears once the sprint has started.
      </p>
    );
  }
  const max = Math.max(1, ...points.flatMap((p) => [p.ideal, p.scope ?? 0, p.remaining ?? 0]));
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const x = (i: number) =>
    PAD.left + (points.length === 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => PAD.top + innerH - (v / max) * innerH;
  const known = points.filter((p) => p.remaining !== null);
  const last = known[known.length - 1];
  const summary = last
    ? `Burndown chart. On ${formatDay(last.date)}, ${last.remaining} ${unit} remained of ${last.scope}; an even pace would be ${last.ideal}.`
    : 'Burndown chart.';
  const ticks = [0, 0.5, 1].map((f) => Math.round(max * f));
  const labelEvery = Math.max(1, Math.ceil(points.length / 7));

  return (
    <figure className="m-0">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={summary}
        className="text-muted-foreground h-auto w-full"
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
            <text x={PAD.left - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill="currentColor">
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
        <path
          d={path(points, (p) => p.ideal, x, y)}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.6}
          strokeDasharray="5 4"
        />
        <path
          d={path(points, (p) => p.scope, x, y)}
          fill="none"
          stroke="#f59e0b"
          strokeOpacity={0.55}
          strokeWidth={1.5}
        />
        <path
          d={path(points, (p) => p.remaining, x, y)}
          fill="none"
          className="stroke-primary"
          strokeWidth={2.5}
        />
        {known.map((p) => (
          <circle
            key={p.date}
            cx={x(points.indexOf(p))}
            cy={y(p.remaining!)}
            r={3}
            className="fill-primary"
          />
        ))}
      </svg>
      <figcaption className="text-muted-foreground mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <span>
          <span className="bg-primary mr-1 inline-block h-0.5 w-4 align-middle" aria-hidden />
          Remaining ({unit})
        </span>
        <span>
          <span
            className="mr-1 inline-block h-0.5 w-4 border-t-2 border-dashed border-current align-middle"
            aria-hidden
          />
          Even pace
        </span>
        <span>
          <span className="mr-1 inline-block h-0.5 w-4 bg-amber-500/60 align-middle" aria-hidden />
          Total scope
        </span>
      </figcaption>
      <table className="sr-only">
        <caption>Burndown data</caption>
        <thead>
          <tr>
            <th>Day</th>
            <th>Remaining</th>
            <th>Even pace</th>
            <th>Scope</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.date}>
              <td>{p.date}</td>
              <td>{p.remaining ?? 'not yet'}</td>
              <td>{p.ideal}</td>
              <td>{p.scope ?? 'not yet'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
