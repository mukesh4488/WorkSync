import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { TaskFilters } from './projects-api';

const list = (value: string | null): string[] | undefined =>
  value ? value.split(',').filter(Boolean) : undefined;

export interface FilterState {
  q: string;
  status: string[];
  priority: string[];
  assignee: string; // "" | "me" | "unassigned" | user id
  label: string;
  overdue: boolean;
}

/**
 * Filters live in the page address (?q=…&priority=HIGH&assignee=me), so a filtered view can be
 * bookmarked or shared, and survives a reload. The open task (?task=id) is kept untouched.
 */
export function useTaskFilters() {
  const [params, setParams] = useSearchParams();

  const state: FilterState = useMemo(
    () => ({
      q: params.get('q') ?? '',
      status: list(params.get('status')) ?? [],
      priority: list(params.get('priority')) ?? [],
      assignee: params.get('assignee') ?? '',
      label: params.get('label') ?? '',
      overdue: params.get('overdue') === '1',
    }),
    [params],
  );

  /** Filters in the shape the API wants. */
  const query: TaskFilters = useMemo(
    () => ({
      q: state.q || undefined,
      status: state.status.length ? state.status : undefined,
      priority: state.priority.length ? state.priority : undefined,
      assignee: state.assignee || undefined,
      labelId: state.label || undefined,
      overdue: state.overdue || undefined,
    }),
    [state],
  );

  const set = useCallback(
    (patch: Partial<FilterState>) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          const apply = (key: string, value: string | string[] | boolean | undefined) => {
            const text = Array.isArray(value)
              ? value.join(',')
              : value === true
                ? '1'
                : value === false
                  ? ''
                  : (value ?? '');
            if (text) next.set(key, text);
            else next.delete(key);
          };
          if ('q' in patch) apply('q', patch.q);
          if ('status' in patch) apply('status', patch.status);
          if ('priority' in patch) apply('priority', patch.priority);
          if ('assignee' in patch) apply('assignee', patch.assignee);
          if ('label' in patch) apply('label', patch.label);
          if ('overdue' in patch) apply('overdue', patch.overdue);
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  const clear = useCallback(
    () => set({ q: '', status: [], priority: [], assignee: '', label: '', overdue: false }),
    [set],
  );
  const active =
    state.q ||
    state.status.length ||
    state.priority.length ||
    state.assignee ||
    state.label ||
    state.overdue;

  const taskId = params.get('task');
  const openTask = useCallback(
    (id: string | null) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (id) next.set('task', id);
          else next.delete('task');
          return next;
        },
        { replace: false },
      ),
    [setParams],
  );

  return { state, query, set, clear, active: Boolean(active), taskId, openTask };
}
