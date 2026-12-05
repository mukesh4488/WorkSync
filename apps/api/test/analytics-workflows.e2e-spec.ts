import type { INestApplication } from '@nestjs/common';
import type { WorkflowAnalyticsDto, WorkflowRunStatus } from '@worksync/shared';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, resetProjectData, World } from './project-helpers';

const FROM = '2026-12-01';
const TO = '2026-12-07';
const at = (iso: string) => new Date(iso);

/** Workflow analytics (Phase 12, slice 2): every number is compared with the run records. */
describe('Workflow analytics API (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let ws2: { id: string };
  let a: { id: string }; // project A, workspace 1
  let b: { id: string }; // project B, workspace 1
  let c: { id: string }; // project C, workspace 2

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetProjectData(app);
    await prisma.workflowExecution.deleteMany();
    await prisma.workflow.deleteMany();
    await prisma.workspace.deleteMany({ where: { slug: { startsWith: 'second-' } } });
    ws2 = await prisma.workspace.create({
      data: {
        organizationId: w.org.id,
        name: 'Second',
        slug: `second-${randomUUID().slice(0, 6)}`,
      },
    });
    a = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    b = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
    c = await mkProject(w.pm, w.org.id, ws2.id, 'Gamma');
  });

  const mkWorkflow = (
    name: string,
    over: { workspaceId?: string; orgId?: string; by?: string; archived?: boolean } = {},
  ) =>
    prisma.workflow.create({
      data: {
        organizationId: over.orgId ?? w.org.id,
        workspaceId: over.workspaceId ?? w.workspace.id,
        name,
        triggerType: 'task.created',
        trigger: { type: 'task.created' },
        conditions: [],
        actions: [{ type: 'task.set_priority', priority: 'HIGH' }],
        createdById: over.by ?? w.admin.id,
        archivedAt: over.archived ? at('2026-11-01T00:00:00.000Z') : null,
        archivedById: over.archived ? w.admin.id : null,
      },
    });
  /** One run. `ms` = how long it ran (startedAt → finishedAt) when both are known. */
  const run = (
    workflow: { id: string; name: string },
    status: WorkflowRunStatus,
    createdAt: string,
    o: { ms?: number | null; projectId?: string; orgId?: string; started?: boolean } = {},
  ) => {
    const created = at(createdAt);
    // the database insists: finished runs (even skipped ones) have a finish time, others never do
    const terminal = status === 'SUCCEEDED' || status === 'FAILED' || status === 'SKIPPED';
    const startedAt = o.ms != null || o.started ? created : null;
    const finishedAt = terminal ? new Date(created.getTime() + (o.ms ?? 0)) : null;
    const orgId = o.orgId ?? w.org.id;
    return prisma.workflowExecution.create({
      data: {
        organizationId: orgId,
        workflowId: workflow.id,
        workflowName: workflow.name,
        workflowVersion: 1,
        definition: {
          schemaVersion: 1,
          trigger: { type: 'task.created' },
          conditions: [],
          actions: [{ type: 'task.set_priority', priority: 'HIGH' }],
        } as never,
        eventId: randomUUID(),
        eventType: 'task.created',
        context: {
          version: 1,
          event: 'task.created',
          organizationId: orgId,
          projectId: o.projectId ?? a.id,
        } as never,
        status,
        error: status === 'FAILED' ? 'boom' : null,
        createdAt: created,
        startedAt,
        finishedAt,
      },
    });
  };

  const get = async (query: Record<string, string> = {}, user = w.member, orgId = w.org.id) => {
    const qs = new URLSearchParams({ from: FROM, to: TO, ...query }).toString();
    return user.b.get(`${API}/organizations/${orgId}/analytics/workflows?${qs}`);
  };
  const data = async (query: Record<string, string> = {}) => {
    const res = await get(query);
    expect(res.status).toBe(200);
    return res.body as WorkflowAnalyticsDto;
  };

  /**
   * Workflow "Notify" (workspace 1): 3 succeeded (1s, 3s, 5s), 1 failed (8s), 1 skipped, 1 queued.
   * Workflow "Archived" (workspace 1, archived): 1 succeeded (2s) -- still history.
   * Workflow "Gamma flow" (workspace 2): 1 failed (4s) on project C.
   */
  const history = async () => {
    const notify = await mkWorkflow('Notify');
    const old = await mkWorkflow('Archived', { archived: true });
    const gamma = await mkWorkflow('Gamma flow', { workspaceId: ws2.id });
    await run(notify, 'SUCCEEDED', '2026-12-01T00:00:00.000Z', { ms: 1000 }); // first instant
    await run(notify, 'SUCCEEDED', '2026-12-02T10:00:00.000Z', { ms: 3000, projectId: b.id });
    await run(notify, 'SUCCEEDED', '2026-12-02T23:59:59.999Z', { ms: 5000 });
    await run(notify, 'FAILED', '2026-12-04T08:00:00.000Z', { ms: 8000 });
    await run(notify, 'SKIPPED', '2026-12-04T09:00:00.000Z');
    await run(notify, 'QUEUED', '2026-12-07T23:59:59.999Z'); // last instant
    await run(old, 'SUCCEEDED', '2026-12-03T12:00:00.000Z', { ms: 2000, projectId: b.id });
    await run(gamma, 'FAILED', '2026-12-05T12:00:00.000Z', { ms: 4000, projectId: c.id });
    // outside the range: one millisecond before, and the first instant after
    await run(notify, 'FAILED', '2026-11-30T23:59:59.999Z', { ms: 99_000 });
    await run(notify, 'SUCCEEDED', '2026-12-08T00:00:00.000Z', { ms: 99_000 });
    return { notify, old, gamma };
  };

  it('totals, statuses, rates and durations match the run records', async () => {
    const { notify, old, gamma } = await history();
    const r = await data();

    expect(r.summary.total).toBe(8);
    expect(r.summary.byStatus).toEqual({
      QUEUED: 1,
      RUNNING: 0,
      SUCCEEDED: 4,
      FAILED: 2,
      SKIPPED: 1,
    });
    expect(r.summary.finished).toBe(6); // skipped and unfinished runs are not "finished"
    expect(r.summary.successRate).toBe(67);
    expect(r.summary.failureRate).toBe(33);
    // (1 + 3 + 5 + 8 + 2 + 4) s over the 6 finished runs
    expect(r.summary.duration).toEqual({ averageMs: 3833, measured: 6 });

    // most runs first; equal totals are ordered by workflow id (created order)
    expect(r.workflows).toEqual([
      {
        workflowId: notify.id,
        name: 'Notify',
        total: 6,
        succeeded: 3,
        failed: 1,
        skipped: 1,
        successRate: 75,
      },
      {
        workflowId: old.id,
        name: 'Archived',
        total: 1,
        succeeded: 1,
        failed: 0,
        skipped: 0,
        successRate: 100,
      },
      {
        workflowId: gamma.id,
        name: 'Gamma flow',
        total: 1,
        succeeded: 0,
        failed: 1,
        skipped: 0,
        successRate: 0,
      },
    ]);
    expect(r.truncated).toBe(false);

    // the same numbers straight from the table
    const rows = await prisma.workflowExecution.findMany({
      where: { createdAt: { gte: at('2026-12-01T00:00:00Z'), lt: at('2026-12-08T00:00:00Z') } },
    });
    expect(rows.length).toBe(r.summary.total);
    for (const [status, n] of Object.entries(r.summary.byStatus)) {
      expect(rows.filter((x) => x.status === status).length).toBe(n);
    }
    const done = rows.filter((x) => x.status === 'SUCCEEDED' || x.status === 'FAILED');
    const total = done.reduce((s, x) => s + (x.finishedAt!.getTime() - x.startedAt!.getTime()), 0);
    expect(Math.round(total / done.length)).toBe(r.summary.duration.averageMs);
  });

  it('the daily series has every day of the range, split at UTC midnight, and adds up to the total', async () => {
    await history();
    const r = await data();
    expect(r.series.map((p) => p.date)).toEqual([
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
      '2026-12-07',
    ]);
    const day = (d: string) => r.series.find((p) => p.date === d)!;
    expect(day('2026-12-01')).toEqual({
      date: '2026-12-01',
      total: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    expect(day('2026-12-02')).toMatchObject({ total: 2, succeeded: 2 }); // 10:00 and 23:59:59.999
    expect(day('2026-12-03')).toMatchObject({ total: 1, succeeded: 1 });
    expect(day('2026-12-04')).toMatchObject({ total: 2, failed: 1, skipped: 1 });
    expect(day('2026-12-05')).toMatchObject({ total: 1, failed: 1 });
    expect(day('2026-12-06')).toMatchObject({ total: 0 }); // an empty day is still a point
    expect(day('2026-12-07')).toMatchObject({ total: 1, succeeded: 0, failed: 0 }); // the queued one
    expect(r.series.reduce((s, p) => s + p.total, 0)).toBe(r.summary.total);
  });

  describe('execution statuses', () => {
    it('counts every status, and running runs are neither finished nor measured', async () => {
      const f = await mkWorkflow('Flow');
      await run(f, 'QUEUED', '2026-12-02T00:00:00.000Z');
      await run(f, 'QUEUED', '2026-12-02T00:00:01.000Z');
      await run(f, 'RUNNING', '2026-12-02T00:00:02.000Z', { started: true });
      await run(f, 'SKIPPED', '2026-12-02T00:00:03.000Z');
      const r = await data();
      expect(r.summary.byStatus).toEqual({
        QUEUED: 2,
        RUNNING: 1,
        SUCCEEDED: 0,
        FAILED: 0,
        SKIPPED: 1,
      });
      expect(r.summary.total).toBe(4);
      expect(r.summary.finished).toBe(0);
      expect(r.summary.successRate).toBeNull(); // nothing finished: no fake 0% or 100%
      expect(r.summary.failureRate).toBeNull();
      expect(r.summary.duration).toEqual({ averageMs: null, measured: 0 });
      expect(r.workflows[0]).toMatchObject({ total: 4, skipped: 1, successRate: null });
    });
    it('a finished run with a missing time is counted but not averaged', async () => {
      const f = await mkWorkflow('Flow');
      await run(f, 'SUCCEEDED', '2026-12-02T00:00:00.000Z', { ms: 2000 });
      await run(f, 'FAILED', '2026-12-02T00:00:01.000Z'); // no startedAt / finishedAt recorded
      await run(f, 'SUCCEEDED', '2026-12-02T00:00:02.000Z', { ms: 0, started: true }); // 0 ms is real
      const r = await data();
      expect(r.summary.finished).toBe(3);
      expect(r.summary.successRate).toBe(67);
      expect(r.summary.duration).toEqual({ averageMs: 1000, measured: 2 });
    });
    it('only 100% successful or only failing runs give 100% / 0%', async () => {
      const f = await mkWorkflow('Flow');
      await run(f, 'FAILED', '2026-12-02T00:00:00.000Z', { ms: 10 });
      let r = await data();
      expect([r.summary.successRate, r.summary.failureRate]).toEqual([0, 100]);
      await prisma.workflowExecution.deleteMany();
      await run(f, 'SUCCEEDED', '2026-12-02T00:00:00.000Z', { ms: 10 });
      r = await data();
      expect([r.summary.successRate, r.summary.failureRate]).toEqual([100, 0]);
    });
  });

  describe('filters', () => {
    it('a workspace limits it to the runs of that workspace’s workflows', async () => {
      const { notify, old } = await history();
      const one = await data({ workspaceId: w.workspace.id });
      expect(one.summary.total).toBe(7);
      expect(one.workflows.map((x) => x.workflowId).sort()).toEqual([notify.id, old.id].sort());
      const two = await data({ workspaceId: ws2.id });
      expect(two.summary.total).toBe(1);
      expect(two.summary.byStatus.FAILED).toBe(1);
      expect(two.summary.duration).toEqual({ averageMs: 4000, measured: 1 });
    });
    it('a project limits it to the runs about that project’s tasks', async () => {
      await history();
      const onB = await data({ projectId: b.id });
      expect(onB.summary.total).toBe(2); // Notify 12-02 and Archived 12-03
      expect(onB.summary.byStatus.SUCCEEDED).toBe(2);
      expect(onB.summary.duration).toEqual({ averageMs: 2500, measured: 2 });
      const onA = await data({ projectId: a.id });
      expect(onA.summary.total).toBe(5);
      const onC = await data({ projectId: c.id });
      expect(onC.summary.total).toBe(1);
      expect(onC.workflows.map((x) => x.name)).toEqual(['Gamma flow']);
    });
    it('workspace and project together; a project of another workspace is not found', async () => {
      await history();
      expect((await data({ workspaceId: ws2.id, projectId: c.id })).summary.total).toBe(1);
      expect((await get({ workspaceId: ws2.id, projectId: a.id })).status).toBe(404);
    });
    it('the date range moves the numbers and the series', async () => {
      await history();
      const r = await data({ from: '2026-11-30', to: '2026-11-30' });
      expect(r.summary.total).toBe(1);
      expect(r.summary.byStatus.FAILED).toBe(1);
      expect(r.summary.duration).toEqual({ averageMs: 99_000, measured: 1 });
      expect(r.series).toHaveLength(1);
    });
  });

  describe('empty data', () => {
    it('no runs gives zeros, no rates, no duration and a full empty series', async () => {
      const r = await data();
      expect(r.summary).toEqual({
        total: 0,
        byStatus: { QUEUED: 0, RUNNING: 0, SUCCEEDED: 0, FAILED: 0, SKIPPED: 0 },
        finished: 0,
        successRate: null,
        failureRate: null,
        duration: { averageMs: null, measured: 0 },
      });
      expect(r.workflows).toEqual([]);
      expect(r.series).toHaveLength(7);
      expect(r.series.every((p) => p.total === 0)).toBe(true);
    });
  });

  it('lists at most 20 workflows and says so only when some were left out', async () => {
    for (let i = 0; i < 20; i += 1) {
      const f = await mkWorkflow(`W${String(i).padStart(2, '0')}`);
      await run(f, 'SUCCEEDED', '2026-12-02T00:00:00.000Z', { ms: 1 });
    }
    let r = await data();
    expect(r.workflows).toHaveLength(20);
    expect(r.truncated).toBe(false); // exactly 20: nothing left out
    await run(await mkWorkflow('W20'), 'SUCCEEDED', '2026-12-02T00:00:00.000Z', { ms: 1 });
    r = await data();
    expect(r.workflows).toHaveLength(20);
    expect(r.truncated).toBe(true);
    expect(r.summary.total).toBe(21); // the totals still count every run
  });

  describe('validation', () => {
    it.each([
      ['from after to', { from: '2026-12-09', to: '2026-12-01' }],
      ['a range over 366 days', { from: '2025-01-01', to: '2026-12-01' }],
      ['a bad date', { to: '12/01/2026' }],
      ['an unknown filter', { status: 'FAILED' }],
      ['a bad project id', { projectId: 'nope' }],
    ])('rejects %s', async (_name, query) => {
      expect((await get(query as Record<string, string>)).status).toBe(400);
    });
    it('defaults to the last 30 days ending today when no dates are given', async () => {
      const f = await mkWorkflow('Flow');
      await run(f, 'SUCCEEDED', new Date().toISOString(), { ms: 5 });
      await run(f, 'SUCCEEDED', new Date(Date.now() - 40 * 86_400_000).toISOString(), { ms: 5 });
      const res = await w.member.b.get(`${API}/organizations/${w.org.id}/analytics/workflows`);
      expect(res.status).toBe(200);
      const r = res.body as WorkflowAnalyticsDto;
      expect(r.series).toHaveLength(30);
      expect(r.summary.total).toBe(1);
    });
  });

  describe('tenant isolation and permissions', () => {
    it('never counts another organization’s runs, and treats its ids as not found', async () => {
      const theirs = await mkProject(w.outsider, w.otherOrg.id, w.otherWorkspace.id, 'Theirs');
      const foreign = await mkWorkflow('Foreign', {
        orgId: w.otherOrg.id,
        workspaceId: w.otherWorkspace.id,
        by: w.outsider.id,
      });
      await run(foreign, 'FAILED', '2026-12-02T00:00:00.000Z', {
        ms: 1,
        orgId: w.otherOrg.id,
        projectId: theirs.id,
      });
      const mine = await mkWorkflow('Mine');
      await run(mine, 'SUCCEEDED', '2026-12-02T00:00:00.000Z', { ms: 1 });
      const r = await data();
      expect(r.summary.total).toBe(1);
      expect(r.workflows.map((x) => x.name)).toEqual(['Mine']);
      expect((await get({ projectId: theirs.id })).status).toBe(404);
      expect((await get({ workspaceId: w.otherWorkspace.id })).status).toBe(404);
      const other = await get({}, w.outsider, w.otherOrg.id);
      expect(other.status).toBe(200);
      expect((other.body as WorkflowAnalyticsDto).workflows.map((x) => x.name)).toEqual([
        'Foreign',
      ]);
    });
    it('is closed to people outside the organization, and to anonymous visitors', async () => {
      expect([403, 404]).toContain((await get({}, w.outsider)).status);
      const anon = await request(app.getHttpServer()).get(
        `${API}/organizations/${w.org.id}/analytics/workflows`,
      );
      expect(anon.status).toBe(401);
    });
    it('every member, even a viewer, may read it', async () => {
      for (const user of [w.viewer, w.member, w.admin, w.owner]) {
        expect((await get({}, user)).status).toBe(200);
      }
    });
  });
});
