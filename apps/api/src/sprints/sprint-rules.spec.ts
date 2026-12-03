import {
  addSprintTasksSchema,
  canTransitionSprint,
  completeSprintSchema,
  createSprintSchema,
  SPRINT_MAX_DAYS,
  SPRINT_STATUSES,
  sprintDayCount,
  sprintNameKey,
  sprintRules,
  updateSprintSchema,
} from '@worksync/shared';

const WS = '0192f0e0-0000-7000-8000-000000000001';
const T1 = '0192f0e0-0000-7000-8000-0000000000a1';
const T2 = '0192f0e0-0000-7000-8000-0000000000a2';
const valid = { workspaceId: WS, name: 'Sprint 1', startDate: '2026-12-07', endDate: '2026-12-20' };

describe('sprint lifecycle', () => {
  it('allows only planned -> active -> completed', () => {
    const allowed = [];
    for (const from of SPRINT_STATUSES)
      for (const to of SPRINT_STATUSES)
        if (canTransitionSprint(from, to)) allowed.push(`${from}>${to}`);
    expect(allowed).toEqual(['PLANNED>ACTIVE', 'ACTIVE>COMPLETED']);
  });

  it('freezes completed sprints and only deletes planned ones', () => {
    expect(sprintRules.canEdit('COMPLETED')).toBe(false);
    expect(sprintRules.canChangeTasks('COMPLETED')).toBe(false);
    expect(sprintRules.canEdit('ACTIVE')).toBe(true);
    expect(sprintRules.canDelete('PLANNED')).toBe(true);
    expect(sprintRules.canDelete('ACTIVE')).toBe(false);
    expect(sprintRules.canDelete('COMPLETED')).toBe(false);
  });
});

describe('sprintDayCount', () => {
  it('counts both the first and the last day', () => {
    expect(sprintDayCount('2026-12-07', '2026-12-07')).toBe(1);
    expect(sprintDayCount('2026-12-07', '2026-12-20')).toBe(14);
    expect(sprintDayCount('2026-12-20', '2026-12-07')).toBe(-12);
  });
  it('is not confused by month ends, leap days or daylight saving', () => {
    expect(sprintDayCount('2028-02-27', '2028-03-01')).toBe(4);
    expect(sprintDayCount('2026-03-28', '2026-03-30')).toBe(3);
  });
});

describe('sprintNameKey', () => {
  it('ignores capitals and extra spaces', () => {
    expect(sprintNameKey('  Sprint   One ')).toBe('sprint one');
    expect(sprintNameKey('SPRINT ONE')).toBe(sprintNameKey('sprint one'));
  });
});

describe('createSprintSchema', () => {
  it('accepts a normal sprint and trims text', () => {
    const r = createSprintSchema.parse({ ...valid, name: '  Sprint 1  ', goal: '  Ship it  ' });
    expect(r.name).toBe('Sprint 1');
    expect(r.goal).toBe('Ship it');
  });
  it('accepts a one-day sprint and no goal', () => {
    expect(createSprintSchema.safeParse({ ...valid, endDate: valid.startDate }).success).toBe(true);
    expect(createSprintSchema.safeParse({ ...valid, goal: null }).success).toBe(true);
  });
  it('rejects an end before the start', () => {
    const r = createSprintSchema.safeParse({ ...valid, endDate: '2026-12-06' });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['endDate']);
  });
  it('rejects sprints longer than the limit but accepts exactly the limit', () => {
    const end = new Date(Date.parse('2026-12-07T00:00:00Z') + (SPRINT_MAX_DAYS - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    expect(createSprintSchema.safeParse({ ...valid, endDate: end }).success).toBe(true);
    const tooLong = new Date(Date.parse(`${end}T00:00:00Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    expect(createSprintSchema.safeParse({ ...valid, endDate: tooLong }).success).toBe(false);
  });
  it('rejects blank or long names, long goals, bad dates and bad ids', () => {
    expect(createSprintSchema.safeParse({ ...valid, name: '   ' }).success).toBe(false);
    expect(createSprintSchema.safeParse({ ...valid, name: 'x'.repeat(81) }).success).toBe(false);
    expect(createSprintSchema.safeParse({ ...valid, goal: 'x'.repeat(501) }).success).toBe(false);
    expect(createSprintSchema.safeParse({ ...valid, startDate: '07/12/2026' }).success).toBe(false);
    expect(createSprintSchema.safeParse({ ...valid, startDate: '2026-02-30' }).success).toBe(false);
    expect(createSprintSchema.safeParse({ ...valid, workspaceId: 'nope' }).success).toBe(false);
  });
});

describe('updateSprintSchema', () => {
  it('accepts partial changes, including clearing the goal', () => {
    expect(updateSprintSchema.safeParse({ name: 'New' }).success).toBe(true);
    expect(updateSprintSchema.safeParse({ goal: null }).success).toBe(true);
  });
  it('rejects empty updates and unknown fields, so status can never be set directly', () => {
    expect(updateSprintSchema.safeParse({}).success).toBe(false);
    expect(updateSprintSchema.safeParse({ status: 'COMPLETED' }).success).toBe(false);
    expect(updateSprintSchema.safeParse({ workspaceId: WS }).success).toBe(false);
    expect(updateSprintSchema.safeParse({ report: {} }).success).toBe(false);
  });
  it('checks the dates when both are sent', () => {
    expect(
      updateSprintSchema.safeParse({ startDate: '2026-12-10', endDate: '2026-12-01' }).success,
    ).toBe(false);
  });
});

describe('addSprintTasksSchema', () => {
  it('needs 1 to 100 distinct task ids', () => {
    expect(addSprintTasksSchema.safeParse({ taskIds: [T1, T2] }).success).toBe(true);
    expect(addSprintTasksSchema.safeParse({ taskIds: [] }).success).toBe(false);
    expect(addSprintTasksSchema.safeParse({ taskIds: [T1, T1] }).success).toBe(false);
    expect(addSprintTasksSchema.safeParse({ taskIds: ['x'] }).success).toBe(false);
    const many = Array.from(
      { length: 101 },
      (_, i) => `0192f0e0-0000-7000-8000-${String(i).padStart(12, '0')}`,
    );
    expect(addSprintTasksSchema.safeParse({ taskIds: many }).success).toBe(false);
  });
});

describe('completeSprintSchema', () => {
  it('requires an explicit choice: a sprint id or null for the backlog', () => {
    expect(completeSprintSchema.safeParse({ carryOverTo: null }).success).toBe(true);
    expect(completeSprintSchema.safeParse({ carryOverTo: WS }).success).toBe(true);
    expect(completeSprintSchema.safeParse({}).success).toBe(false);
    expect(completeSprintSchema.safeParse({ carryOverTo: 'next' }).success).toBe(false);
  });
});
