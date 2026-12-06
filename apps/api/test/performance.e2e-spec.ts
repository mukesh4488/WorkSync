import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, World } from './project-helpers';

/**
 * PERFORMANCE GUARDS, counted rather than timed (so they never flake): how many database
 * statements and how many response bytes a request costs. The same request is measured with a
 * small project and again with a much bigger one. A request that gets MORE statements as the data
 * grows is a hidden "one query per row" loop (N+1); a response that grows without a limit is a
 * missing page size. Both fail here. The absolute budgets are the measured cost plus headroom, so
 * a change that makes a request noticeably more expensive has to be noticed and decided on.
 */
const SMALL = 20;
const LARGE = 400;

describe('Performance guards (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;
  let project: { id: string };
  let channelId: string;
  let taskId: string;
  let created = 0;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Big project');
    const ch = await w.owner.b
      .post(`${API}/organizations/${w.org.id}/channels`)
      .send({ workspaceId: w.workspace.id, type: 'PUBLIC', name: 'general' });
    channelId = ch.body.channel.id;
  });
  afterAll(async () => {
    await app.close();
  });

  /** Adds `count` realistic tasks: assignees, a label, comments, history, some overdue. */
  async function seed(count: number) {
    const label = await prisma.label.upsert({
      where: { projectId_name: { projectId: project.id, name: 'perf' } },
      update: {},
      create: { organizationId: w.org.id, projectId: project.id, name: 'perf', color: '#4f46e5' },
    });
    const statuses = [
      'BACKLOG',
      'TODO',
      'IN_PROGRESS',
      'IN_REVIEW',
      'COMPLETED',
      'CANCELLED',
    ] as const;
    const first = created;
    await prisma.task.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        organizationId: w.org.id,
        projectId: project.id,
        number: first + i + 1,
        title: `Task ${first + i + 1}`,
        status: statuses[(first + i) % statuses.length]!,
        position: first + i + 1,
        createdById: w.pm.id,
        dueDate: i % 5 === 0 ? new Date('2020-01-01') : null,
      })),
    });
    created += count;
    const tasks = await prisma.task.findMany({
      where: { projectId: project.id, number: { gt: first } },
      select: { id: true },
    });
    taskId = tasks[0]!.id;
    await prisma.taskAssignee.createMany({
      data: tasks.flatMap((t) => [
        { taskId: t.id, userId: w.dev.id },
        { taskId: t.id, userId: w.member.id },
      ]),
    });
    await prisma.taskLabel.createMany({
      data: tasks.map((t) => ({ taskId: t.id, labelId: label.id })),
    });
    await prisma.taskComment.createMany({
      data: tasks.flatMap((t) =>
        [1, 2].map((n) => ({
          organizationId: w.org.id,
          taskId: t.id,
          authorId: w.dev.id,
          body: `Comment ${n}`,
        })),
      ),
    });
    await prisma.message.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        organizationId: w.org.id,
        channelId,
        authorId: i % 2 ? w.owner.id : w.member.id,
        body: `Message ${first + i}`,
      })),
    });
    await prisma.notification.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        organizationId: w.org.id,
        recipientId: w.dev.id,
        type: 'TASK_ASSIGNED' as const,
        ref: { taskId: tasks[i % tasks.length]!.id },
        dedupeKey: `perf-${first}-${i}`,
      })),
    });
    // one task with many comments, to see that the task detail does not loop over them
  }

  const org = (p: string) => `${API}/organizations/${w.org.id}${p}`;
  const endpoints: {
    name: string;
    send: () => Promise<import('supertest').Response>;
    maxStatements: number;
    maxBytes: number;
    /** Cost that grows with the data up to a fixed cap, on purpose or known; explained at the entry. */
    boundedGrowth?: string;
  }[] = [
    {
      name: 'board: project tasks (limit 200)',
      send: () => w.dev.b.get(org(`/projects/${project.id}/tasks?limit=200`)),
      maxStatements: 20,
      maxBytes: 600_000,
    },
    {
      name: 'organization task list',
      send: () => w.dev.b.get(org('/tasks')),
      maxStatements: 20,
      maxBytes: 600_000,
    },
    {
      name: 'project overview data',
      send: () => w.dev.b.get(org(`/projects/${project.id}`)),
      maxStatements: 10,
      maxBytes: 20_000,
    },
    {
      name: 'project list',
      send: () => w.dev.b.get(org('/projects')),
      maxStatements: 10,
      maxBytes: 50_000,
    },
    {
      name: 'task detail',
      send: () => w.dev.b.get(org(`/tasks/${taskId}`)),
      maxStatements: 40,
      maxBytes: 60_000,
    },
    {
      name: 'organization stats',
      send: () => w.dev.b.get(org('/stats')),
      maxStatements: 15,
      maxBytes: 20_000,
    },
    {
      name: 'analytics: tasks',
      send: () => w.dev.b.get(org('/analytics/tasks')),
      maxStatements: 15,
      maxBytes: 40_000,
    },
    {
      name: 'analytics: sprints',
      send: () => w.dev.b.get(org('/analytics/sprints')),
      maxStatements: 10,
      maxBytes: 60_000,
    },
    {
      name: 'analytics: workflows',
      send: () => w.dev.b.get(org('/analytics/workflows')),
      maxStatements: 10,
      maxBytes: 60_000,
    },
    {
      name: 'AI risks (measuring, AI off)',
      send: () => w.dev.b.post(org('/ai/risks')).send({ projectId: project.id }),
      maxStatements: 25,
      maxBytes: 30_000,
    },
    {
      name: 'chat: newest messages',
      send: () => w.owner.b.get(org(`/channels/${channelId}/messages`)),
      maxStatements: 12,
      maxBytes: 150_000,
    },
    {
      name: 'chat: channel list',
      send: () => w.owner.b.get(org('/channels')),
      maxStatements: 12,
      maxBytes: 50_000,
    },
    {
      name: 'notifications list',
      send: () => w.dev.b.get(org('/notifications')),
      maxStatements: 30,
      maxBytes: 150_000,
    },
    {
      name: 'unread count',
      send: () => w.dev.b.get(org('/notifications/unread-count')),
      maxStatements: 130,
      maxBytes: 2_000,
      // KNOWN LIMIT (see IMPLEMENTATION_STATUS, Phase 14): the bell's count re-checks access once per unread
      // row it reads (the newest 100; the number shown stops at 99, "99+"), with its own queries (ADR-032).
      // This test seeds task-assignment rows only: with 100 unread that costs about 104 statements per call.
      // Chat mentions need two queries per row, so about twice as many (estimated from the code, NOT measured
      // here). The cost is bounded by the 100 rows read, never unbounded; this guard fails if the
      // task-assignment case ever exceeds its budget.
      boundedGrowth: 'at most 100 rows are read per call',
    },
    {
      name: 'members',
      send: () => w.dev.b.get(org('/members')),
      maxStatements: 8,
      maxBytes: 20_000,
    },
  ];

  /** Runs one request and reports how many statements it sent to the database. */
  async function measure(send: () => Promise<import('supertest').Response>) {
    const spy = jest.spyOn(Client.prototype, 'query');
    try {
      const res = await send();
      return {
        status: res.status,
        statements: spy.mock.calls.length,
        bytes: Buffer.byteLength(res.text ?? ''),
      };
    } finally {
      spy.mockRestore();
    }
  }

  it('costs the same number of database statements for 20 rows as for 400', async () => {
    await seed(SMALL);
    const small: Record<string, Awaited<ReturnType<typeof measure>>> = {};
    for (const e of endpoints) small[e.name] = await measure(e.send);
    await seed(LARGE - SMALL);
    const large: Record<string, Awaited<ReturnType<typeof measure>>> = {};
    for (const e of endpoints) large[e.name] = await measure(e.send);

    const problems: string[] = [];
    const table: string[] = [];
    for (const e of endpoints) {
      const s = small[e.name]!;
      const l = large[e.name]!;
      table.push(`${e.name}: ${s.statements} -> ${l.statements} statements, ${l.bytes} bytes`);
      if (![200, 201].includes(s.status) || ![200, 201].includes(l.status)) {
        problems.push(`${e.name}: answered ${s.status}/${l.status}`);
        continue;
      }
      if (l.statements > s.statements && !e.boundedGrowth)
        problems.push(
          `${e.name}: grows with the data (${s.statements} -> ${l.statements} statements)`,
        );
      if (l.statements > e.maxStatements)
        problems.push(
          `${e.name}: ${l.statements} statements is over the budget of ${e.maxStatements}`,
        );
      if (l.bytes > e.maxBytes)
        problems.push(`${e.name}: ${l.bytes} bytes is over the budget of ${e.maxBytes}`);
    }
    if (process.env.PERF_REPORT) console.info(table.join('\n'));
    expect(problems).toEqual([]);
  });

  it('never returns an unbounded list: page sizes are enforced however much data exists', async () => {
    // the biggest array in the answer, whatever the response calls it
    const rows = (body: Record<string, unknown>) =>
      Math.max(0, ...Object.values(body).map((v) => (Array.isArray(v) ? v.length : 0)));
    const board = await w.dev.b.get(org(`/projects/${project.id}/tasks?limit=200`));
    expect(board.status).toBe(200);
    expect(rows(board.body)).toBeGreaterThan(0);
    expect(rows(board.body)).toBeLessThanOrEqual(200);
    const tooMany = await w.dev.b.get(org(`/projects/${project.id}/tasks?limit=100000`));
    expect([200, 400]).toContain(tooMany.status);
    if (tooMany.status === 200) expect(rows(tooMany.body)).toBeLessThanOrEqual(200);
    const msgs = await w.owner.b.get(org(`/channels/${channelId}/messages?limit=100000`));
    expect([200, 400]).toContain(msgs.status);
    if (msgs.status === 200) expect(rows(msgs.body)).toBeLessThanOrEqual(100);
    const notes = await w.dev.b.get(org('/notifications?limit=100000'));
    expect([200, 400]).toContain(notes.status);
    if (notes.status === 200) expect(rows(notes.body)).toBeLessThanOrEqual(100);
  });

  it('keeps the task detail flat when a task has many comments', async () => {
    const before = await measure(() => w.dev.b.get(org(`/tasks/${taskId}`)));
    await prisma.taskComment.createMany({
      data: Array.from({ length: 150 }, (_, i) => ({
        organizationId: w.org.id,
        taskId,
        authorId: w.member.id,
        body: `More ${i}`,
      })),
    });
    const after = await measure(() => w.dev.b.get(org(`/tasks/${taskId}`)));
    expect(after.status).toBe(200);
    expect(after.statements).toBeLessThanOrEqual(before.statements);
  });
});
