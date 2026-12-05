import type { RiskIndicator, RiskSeverity } from '@worksync/shared';

/** What was measured in the database for one project. Counts and a few example keys only. */
export interface RiskInput {
  open: number;
  overdue: { count: number; keys: string[] };
  blocked: { count: number; keys: string[] };
  unassigned: { count: number; keys: string[] };
  /** In progress and not touched for `stalledDays` days. */
  stalled: { count: number; keys: string[]; days: number };
  /** Due within `dueSoonDays` days and still in Backlog or To Do. */
  dueSoon: { count: number; keys: string[]; days: number };
  /** The active sprint of the project's workspace, counting only this project's tasks. */
  sprint: { planned: number; done: number; elapsedPercent: number } | null;
  workflowFailures: { count: number; days: number };
}

const percentOf = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 100) : 0;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The rule for every severity lives here, in numbers anyone can read and test. */
export const RISK_RULES = {
  overdue: { highShare: 30, mediumShare: 10, highCount: 10, mediumCount: 3 },
  blocked: { highShare: 30, mediumShare: 10 },
  unassigned: { minCount: 3, minShare: 20, highShare: 50 },
  stalled: { mediumCount: 3, highCount: 6 },
  dueSoon: { mediumCount: 3, highCount: 6 },
  sprint: { minPlanned: 3, mediumGap: 25, highGap: 40 },
  workflow: { mediumCount: 3, highCount: 10 },
} as const;

/**
 * Turns measured numbers into risk indicators. No model is involved: this is arithmetic, so an
 * indicator is either true or not there. Most serious first.
 */
export function computeRisks(input: RiskInput): RiskIndicator[] {
  const out: RiskIndicator[] = [];
  const add = (indicator: RiskIndicator) => out.push(indicator);
  const R = RISK_RULES;

  if (input.overdue.count > 0) {
    const share = percentOf(input.overdue.count, input.open);
    const severity: RiskSeverity =
      share >= R.overdue.highShare || input.overdue.count >= R.overdue.highCount
        ? 'HIGH'
        : share >= R.overdue.mediumShare || input.overdue.count >= R.overdue.mediumCount
          ? 'MEDIUM'
          : 'LOW';
    add({
      id: 'OVERDUE_TASKS',
      severity,
      title: 'Overdue tasks',
      detail: `${plural(input.overdue.count, 'open task')} ${input.overdue.count === 1 ? 'is' : 'are'} past the due date (${share}% of ${input.open} open).`,
      metrics: { overdue: input.overdue.count, open: input.open, sharePercent: share },
      taskKeys: input.overdue.keys,
    });
  }
  if (input.blocked.count > 0) {
    const share = percentOf(input.blocked.count, input.open);
    const severity: RiskSeverity =
      share >= R.blocked.highShare ? 'HIGH' : share >= R.blocked.mediumShare ? 'MEDIUM' : 'LOW';
    add({
      id: 'BLOCKED_TASKS',
      severity,
      title: 'Blocked tasks',
      detail: `${plural(input.blocked.count, 'open task')} ${input.blocked.count === 1 ? 'waits' : 'wait'} on unfinished work (${share}% of ${input.open} open).`,
      metrics: { blocked: input.blocked.count, open: input.open, sharePercent: share },
      taskKeys: input.blocked.keys,
    });
  }
  const unassignedShare = percentOf(input.unassigned.count, input.open);
  if (input.unassigned.count >= R.unassigned.minCount && unassignedShare >= R.unassigned.minShare) {
    add({
      id: 'UNASSIGNED_OPEN',
      severity: unassignedShare >= R.unassigned.highShare ? 'HIGH' : 'MEDIUM',
      title: 'Open tasks nobody owns',
      detail: `${input.unassigned.count} of ${input.open} open tasks have no assignee (${unassignedShare}%).`,
      metrics: {
        unassigned: input.unassigned.count,
        open: input.open,
        sharePercent: unassignedShare,
      },
      taskKeys: input.unassigned.keys,
    });
  }
  if (input.stalled.count > 0) {
    add({
      id: 'STALLED_IN_PROGRESS',
      severity:
        input.stalled.count >= R.stalled.highCount
          ? 'HIGH'
          : input.stalled.count >= R.stalled.mediumCount
            ? 'MEDIUM'
            : 'LOW',
      title: 'Work that stopped moving',
      detail: `${plural(input.stalled.count, 'task')} in progress ${input.stalled.count === 1 ? 'has' : 'have'} not changed for ${input.stalled.days} days.`,
      metrics: { stalled: input.stalled.count, days: input.stalled.days },
      taskKeys: input.stalled.keys,
    });
  }
  if (input.dueSoon.count > 0) {
    add({
      id: 'DUE_SOON_NOT_STARTED',
      severity:
        input.dueSoon.count >= R.dueSoon.highCount
          ? 'HIGH'
          : input.dueSoon.count >= R.dueSoon.mediumCount
            ? 'MEDIUM'
            : 'LOW',
      title: 'Due soon but not started',
      detail: `${plural(input.dueSoon.count, 'task')} due within ${input.dueSoon.days} days ${input.dueSoon.count === 1 ? 'is' : 'are'} still in Backlog or To Do.`,
      metrics: { dueSoon: input.dueSoon.count, days: input.dueSoon.days },
      taskKeys: input.dueSoon.keys,
    });
  }
  if (input.sprint && input.sprint.planned >= R.sprint.minPlanned) {
    const donePercent = percentOf(input.sprint.done, input.sprint.planned);
    const gap = input.sprint.elapsedPercent - donePercent;
    if (gap >= R.sprint.mediumGap) {
      add({
        id: 'SPRINT_BEHIND',
        severity: gap >= R.sprint.highGap ? 'HIGH' : 'MEDIUM',
        title: 'Active sprint is behind',
        detail: `${input.sprint.elapsedPercent}% of the sprint time has passed but ${input.sprint.done} of ${input.sprint.planned} tasks of this project are done (${donePercent}%).`,
        metrics: {
          planned: input.sprint.planned,
          done: input.sprint.done,
          elapsedPercent: input.sprint.elapsedPercent,
          donePercent,
        },
        taskKeys: [],
      });
    }
  }
  if (input.workflowFailures.count > 0) {
    add({
      id: 'WORKFLOW_FAILURES',
      severity:
        input.workflowFailures.count >= R.workflow.highCount
          ? 'HIGH'
          : input.workflowFailures.count >= R.workflow.mediumCount
            ? 'MEDIUM'
            : 'LOW',
      title: 'Failed automations',
      detail: `${plural(input.workflowFailures.count, 'automation run')} for this project failed in the last ${input.workflowFailures.days} days.`,
      metrics: { failed: input.workflowFailures.count, days: input.workflowFailures.days },
      taskKeys: [],
    });
  }

  const rank: Record<RiskSeverity, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

export function overallLevel(indicators: RiskIndicator[]): RiskSeverity | 'NONE' {
  if (indicators.some((i) => i.severity === 'HIGH')) return 'HIGH';
  if (indicators.some((i) => i.severity === 'MEDIUM')) return 'MEDIUM';
  return indicators.length > 0 ? 'LOW' : 'NONE';
}
