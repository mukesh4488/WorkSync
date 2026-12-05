import { ANALYTICS_MAX_DAYS, todayIso, type AnalyticsQuery } from '@worksync/shared';

export const TABS = ['overview', 'tasks', 'sprints', 'automations'] as const;
export type AnalyticsTab = (typeof TABS)[number];

export const PRESETS = [
  { days: 7, label: 'Last 7 days' },
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 90 days' },
] as const;

/** The filters shared by every report. Empty text means "no filter". */
export interface AnalyticsFilters {
  from: string;
  to: string;
  workspaceId: string;
  projectId: string;
}

const DAY = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const shift = (iso: string, days: number) =>
  new Date(Date.parse(iso) + days * DAY).toISOString().slice(0, 10);

/** The last `days` days, today included (UTC, like the server). */
export function lastDays(days: number, today = todayIso()) {
  return { from: shift(today, -(days - 1)), to: today };
}

/** Whole days from `from` to `to`, both included. */
export const daysIn = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / DAY + 1;

/** What the address bar says; anything missing or malformed falls back to the default (30 days). */
export function readFilters(params: URLSearchParams, today = todayIso()): AnalyticsFilters {
  const def = lastDays(30, today);
  const date = (key: string, fallback: string) => {
    const v = params.get(key) ?? '';
    return DATE.test(v) && !Number.isNaN(Date.parse(v)) ? v : fallback;
  };
  const id = (key: string) => {
    const v = params.get(key) ?? '';
    return UUID.test(v) ? v : '';
  };
  return {
    from: date('from', def.from),
    to: date('to', def.to),
    workspaceId: id('workspace'),
    projectId: id('project'),
  };
}

/** Keeps the address short: defaults are left out, so a bookmark stays "the last 30 days". */
export function writeFilters(
  filters: AnalyticsFilters,
  tab: AnalyticsTab,
  today = todayIso(),
): URLSearchParams {
  const def = lastDays(30, today);
  const out = new URLSearchParams();
  if (tab !== 'overview') out.set('tab', tab);
  if (filters.from !== def.from) out.set('from', filters.from);
  if (filters.to !== def.to) out.set('to', filters.to);
  if (filters.workspaceId) out.set('workspace', filters.workspaceId);
  if (filters.projectId) out.set('project', filters.projectId);
  return out;
}

export function readTab(params: URLSearchParams): AnalyticsTab {
  const v = params.get('tab');
  return (TABS as readonly string[]).includes(v ?? '') ? (v as AnalyticsTab) : 'overview';
}

/**
 * Says what is wrong with the filters, or null when they can be sent. The server checks all of
 * this again; this only avoids a request that is certain to fail, and explains why.
 */
export function filterProblem(
  filters: AnalyticsFilters,
  projects: { id: string; workspaceId: string }[] | undefined,
): string | null {
  if (filters.from > filters.to) return 'The start date is after the end date.';
  if (daysIn(filters.from, filters.to) > ANALYTICS_MAX_DAYS)
    return `Choose at most ${ANALYTICS_MAX_DAYS} days.`;
  const project = projects?.find((p) => p.id === filters.projectId);
  if (project && filters.workspaceId && project.workspaceId !== filters.workspaceId)
    return 'That project is not in the selected workspace.';
  return null;
}

/** What is sent to the server. All three reports use exactly the same filters. */
export function toAnalyticsQuery(filters: AnalyticsFilters): AnalyticsQuery {
  return {
    from: filters.from,
    to: filters.to,
    ...(filters.workspaceId ? { workspaceId: filters.workspaceId } : {}),
    ...(filters.projectId ? { projectId: filters.projectId } : {}),
  };
}

export const isDefaultRange = (f: AnalyticsFilters, today = todayIso()) => {
  const def = lastDays(30, today);
  return f.from === def.from && f.to === def.to;
};

// ------------------------------------------------------------------------- formatting

export const percent = (v: number | null) => (v === null ? '—' : `${v}%`);

export function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${Math.round(s * 10) / 10} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${Math.round(s - m * 60)} s`;
  const h = Math.floor(m / 60);
  return `${h} h ${m - h * 60} min`;
}

export const formatDays = (v: number | null) => (v === null ? '—' : `${v} days`);
