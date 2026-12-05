import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkflowActionRegistry } from '../src/workflows/action-registry';
import { WorkflowEngine } from '../src/workflows/workflow-engine.service';
import { WorkflowRunner } from '../src/workflows/workflow-runner.service';
import { createTestApp, resetDatabase } from './helpers';
import {
  API,
  buildWorld,
  mkLabel,
  mkProject,
  mkTask,
  resetProjectData,
  World,
} from './project-helpers';

type Body = Record<string, unknown>;

/** The workflow API (Phase 10, slice 6): CRUD, history, dry run, manual retry. */
describe('Workflow API (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let runner: WorkflowRunner;
  let registry: WorkflowActionRegistry;
  let w: World;
  let project: { id: string; key: string };
  let task: { id: string; key: string };

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    runner = app.get(WorkflowRunner);
    registry = app.get(WorkflowActionRegistry);
    await resetDatabase(app);
    w = await buildWorld(app);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    await resetProjectData(app);
    await prisma.workflow.deleteMany();
    await prisma.outboxEvent.deleteMany();
    project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    task = await mkTask(w.member, w.org.id, project.id);
    await prisma.outboxEvent.deleteMany();
  });

  // ---------------------------------------------------------------- helpers
  const base = (orgId = w.org.id) => `${API}/organizations/${orgId}/workflows`;
  const def = (over: Body = {}): Body => ({
    name: 'Auto triage',
    workspaceId: w.workspace.id,
    trigger: { type: 'task.created' },
    conditions: [],
    actions: [{ type: 'task.set_priority', priority: 'HIGH' }],
    ...over,
  });
  const create = async (over: Body = {}, user = w.admin) => {
    const res = await user.b.post(base()).send(def(over));
    expect(res.status).toBe(201);
    return res.body.workflow as { id: string; version: number; enabled: boolean };
  };
  const audit = (action: string) => prisma.auditLog.findMany({ where: { action } });
  const mkRun = async (workflowId: string, actions: Body[], over: Body = {}) =>
    prisma.workflowExecution.create({
      data: {
        organizationId: w.org.id,
        workflowId,
        workflowName: 'Workflow',
        workflowVersion: 1,
        definition: {
          schemaVersion: 1,
          trigger: { type: 'task.created' },
          conditions: [],
          actions,
        } as never,
        eventId: randomUUID(),
        eventType: 'task.created',
        context: {
          version: 1,
          event: 'task.created',
          organizationId: w.org.id,
          workspaceId: w.workspace.id,
          projectId: project.id,
          taskId: task.id,
          actor: { kind: 'user', userId: w.member.id },
          chain: { depth: 0, ancestorWorkflowIds: [] },
        } as never,
        ...over,
      } as never,
    });
  const go = (id: string, messageAttempt = 1) =>
    prisma.workflowExecution
      .findUniqueOrThrow({ where: { id } })
      .then((ex) => runner.run(w.org.id, id, ex.workflowId, messageAttempt));
  const roles = () =>
    [
      ['owner', w.owner, true],
      ['admin', w.admin, true],
      ['project manager', w.pm, false],
      ['developer', w.dev, false],
      ['member', w.member, false],
      ['viewer', w.viewer, false],
    ] as const;

  // ================================================================ CRUD
  describe('create, view, update', () => {
    it('creates a workflow that starts switched off, with an audit entry', async () => {
      const wf = await create();
      expect(wf).toMatchObject({ enabled: false, version: 1 });
      const res = await w.viewer.b.get(`${base()}/${wf.id}`).expect(200);
      expect(res.body.workflow).toMatchObject({
        name: 'Auto triage',
        workspaceId: w.workspace.id,
        projectId: null,
        createdById: w.admin.id,
        archivedAt: null,
        trigger: { type: 'task.created' },
      });
      const [a] = await audit('workflow.created');
      expect(a).toMatchObject({ actorId: w.admin.id, organizationId: w.org.id, targetId: wf.id });
    });

    it('can create a switched-on, project-level workflow', async () => {
      const wf = await create({ enabled: true, projectId: project.id });
      expect(wf.enabled).toBe(true);
      expect((await prisma.workflow.findUniqueOrThrow({ where: { id: wf.id } })).triggerType).toBe(
        'task.created',
      );
    });

    it('refuses bad bodies with a clear 400 and writes nothing', async () => {
      const bad: [string, Body][] = [
        ['no actions', def({ actions: [] })],
        ['unknown action', def({ actions: [{ type: 'task.delete' }] })],
        ['unknown trigger', def({ trigger: { type: 'task.deleted' } })],
        ['extra field', def({ secret: 'x' })],
        ['short name', def({ name: 'x' })],
        ['no workspace', { ...def(), workspaceId: undefined }],
        ['bad status', def({ actions: [{ type: 'task.set_status', status: 'DONE-ISH' }] })],
        [
          'too many actions',
          def({
            actions: Array.from({ length: 11 }, () => ({
              type: 'task.set_priority',
              priority: 'LOW',
            })),
          }),
        ],
        [
          'four comments',
          def({
            actions: Array.from({ length: 4 }, () => ({ type: 'task.add_comment', text: 'x' })),
          }),
        ],
        [
          'duplicate condition',
          def({ conditions: [{ type: 'task.is_unassigned' }, { type: 'task.is_unassigned' }] }),
        ],
      ];
      for (const [, body] of bad) {
        const res = await w.admin.b.post(base()).send(body);
        expect([res.status, res.body.statusCode]).toEqual([400, 400]);
        expect(res.body).toHaveProperty('message');
      }
      expect(await prisma.workflow.count()).toBe(0);
    });

    it('checks the ids inside the definition against the organization and project', async () => {
      const other = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      const elsewhere = await mkLabel(w.pm, w.org.id, other.id, 'beta');
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      const theirs = await mkLabel(w.outsider, w.otherOrg.id, theirProject.id, 'theirs');
      const cases: [Body, string][] = [
        [def({ actions: [{ type: 'task.assign', userId: w.outsider.id }] }), 'actions.0.userId'],
        [def({ actions: [{ type: 'task.assign', userId: randomUUID() }] }), 'actions.0.userId'],
        [def({ trigger: { type: 'task.assigned', userId: w.outsider.id } }), 'trigger.userId'],
        [
          def({
            projectId: project.id,
            actions: [{ type: 'task.add_label', labelId: elsewhere.id }],
          }),
          'actions.0.labelId',
        ],
        [def({ actions: [{ type: 'task.add_label', labelId: theirs.id }] }), 'actions.0.labelId'],
        [
          def({ conditions: [{ type: 'task.has_label', labelId: randomUUID() }] }),
          'conditions.0.labelId',
        ],
        [
          def({ trigger: { type: 'github.pull_request.merged', repositoryId: randomUUID() } }),
          'trigger.repositoryId',
        ],
      ];
      for (const [body, path] of cases) {
        const res = await w.admin.b.post(base()).send(body);
        expect(res.status).toBe(400);
        expect(res.body.details).toEqual([expect.objectContaining({ path })]);
      }
      // a label of any project of the workspace is fine for a workspace-level workflow
      await w.admin.b
        .post(base())
        .send(def({ actions: [{ type: 'task.add_label', labelId: elsewhere.id }] }))
        .expect(201);
      expect(await prisma.workflow.count()).toBe(1);
    });

    it('refuses another organization’s workspace or project, and an archived project', async () => {
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      expect(
        (await w.admin.b.post(base()).send(def({ workspaceId: w.otherWorkspace.id }))).status,
      ).toBe(404);
      expect((await w.admin.b.post(base()).send(def({ projectId: theirProject.id }))).status).toBe(
        404,
      );
      expect((await w.admin.b.post(base()).send(def({ projectId: randomUUID() }))).status).toBe(
        404,
      );
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } });
      expect((await w.admin.b.post(base()).send(def({ projectId: project.id }))).status).toBe(409);
      expect(await prisma.workflow.count()).toBe(0);
    });

    it('updates: the version goes up only when trigger, conditions or actions really change', async () => {
      const wf = await create();
      const url = `${base()}/${wf.id}`;
      let res = await w.admin.b
        .patch(url)
        .send({ name: 'Renamed', description: 'Why' })
        .expect(200);
      expect(res.body.workflow).toMatchObject({
        name: 'Renamed',
        description: 'Why',
        version: 1,
        updatedById: w.admin.id,
      });
      res = await w.admin.b
        .patch(url)
        .send({ actions: [{ type: 'task.set_priority', priority: 'HIGH' }] })
        .expect(200);
      expect(res.body.workflow.version).toBe(1); // same actions
      res = await w.admin.b
        .patch(url)
        .send({ actions: [{ type: 'task.set_priority', priority: 'LOW' }] })
        .expect(200);
      expect(res.body.workflow.version).toBe(2);
      res = await w.admin.b
        .patch(url)
        .send({ trigger: { type: 'task.status_changed', to: 'COMPLETED' } })
        .expect(200);
      expect(res.body.workflow).toMatchObject({
        version: 3,
        trigger: { type: 'task.status_changed', to: 'COMPLETED' },
      });
      expect((await prisma.workflow.findUniqueOrThrow({ where: { id: wf.id } })).triggerType).toBe(
        'task.status_changed',
      );
      res = await w.admin.b.patch(url).send({ description: null }).expect(200);
      expect(res.body.workflow.description).toBeNull();
      const fields = (await audit('workflow.updated')).map(
        (a) => (a.metadata as { fields: string[] }).fields,
      );
      expect(fields).toEqual(
        expect.arrayContaining([
          ['name', 'description'],
          ['actions'],
          ['trigger'],
          ['description'],
        ]),
      );
    });

    it('refuses bad updates: empty, scope fields, invalid or foreign ids; nothing changes', async () => {
      const wf = await create();
      const url = `${base()}/${wf.id}`;
      for (const body of [
        {},
        { workspaceId: w.workspace.id },
        { projectId: project.id },
        { id: randomUUID() },
        { actions: [] },
        { name: 'x' },
        { enabled: 'yes' },
      ]) {
        expect((await w.admin.b.patch(url).send(body)).status).toBe(400);
      }
      const res = await w.admin.b
        .patch(url)
        .send({ actions: [{ type: 'task.assign', userId: w.outsider.id }] });
      expect(res.status).toBe(400);
      expect(res.body.details[0].path).toBe('actions.0.userId');
      expect(await prisma.workflow.findUniqueOrThrow({ where: { id: wf.id } })).toMatchObject({
        version: 1,
        name: 'Auto triage',
      });
    });

    it('switches on and off, and records who did it', async () => {
      const wf = await create();
      let res = await w.admin.b.post(`${base()}/${wf.id}/enable`).expect(200);
      expect(res.body.workflow.enabled).toBe(true);
      res = await w.owner.b.post(`${base()}/${wf.id}/disable`).expect(200);
      expect(res.body.workflow.enabled).toBe(false);
      await w.admin.b.patch(`${base()}/${wf.id}`).send({ enabled: true }).expect(200);
      expect((await audit('workflow.enabled')).map((a) => a.actorId)).toEqual([
        w.admin.id,
        w.admin.id,
      ]);
      expect((await audit('workflow.disabled')).map((a) => a.actorId)).toEqual([w.owner.id]);
      // already on: no second entry
      await w.admin.b.post(`${base()}/${wf.id}/enable`).expect(200);
      expect(await audit('workflow.enabled')).toHaveLength(2);
    });

    it('will not switch on a workflow whose references have gone bad, or whose project is archived', async () => {
      const label = await mkLabel(w.pm, w.org.id, project.id, 'bug');
      const wf = await create({
        projectId: project.id,
        actions: [{ type: 'task.add_label', labelId: label.id }],
      });
      await prisma.label.delete({ where: { id: label.id } });
      const res = await w.admin.b.post(`${base()}/${wf.id}/enable`);
      expect(res.status).toBe(400);
      expect(res.body.details[0].path).toBe('actions.0.labelId');
      const wf2 = await create({ projectId: project.id });
      await prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } });
      expect((await w.admin.b.post(`${base()}/${wf2.id}/enable`)).status).toBe(409);
      expect((await prisma.workflow.findUniqueOrThrow({ where: { id: wf2.id } })).enabled).toBe(
        false,
      );
    });
  });

  // ============================================================== list
  describe('list and pagination', () => {
    it('pages through workflows newest first with no repeats, and caps the page size', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) ids.push((await create({ name: `Flow ${i}` })).id);
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res: { body: { workflows: { id: string }[]; nextCursor: string | null } } =
          await w.viewer.b.get(`${base()}?limit=3${cursor ? `&after=${cursor}` : ''}`).expect(200);
        expect(res.body.workflows.length).toBeLessThanOrEqual(3);
        seen.push(...res.body.workflows.map((x) => x.id));
        cursor = res.body.nextCursor;
        pages++;
      } while (cursor);
      expect(pages).toBe(3);
      expect(seen).toEqual([...ids].reverse());
      for (const q of [
        'limit=0',
        'limit=101',
        'limit=abc',
        'after=nope',
        'enabled=maybe',
        'workspaceId=1',
      ]) {
        expect((await w.viewer.b.get(`${base()}?${q}`)).status).toBe(400);
      }
      const all = await w.viewer.b.get(`${base()}?limit=100`).expect(200);
      expect(all.body.workflows).toHaveLength(7);
      expect(all.body.nextCursor).toBeNull();
    });

    it('filters by workspace, project, enabled and archived, and hides archived by default', async () => {
      const a = await create({ projectId: project.id, enabled: true });
      const b = await create();
      const c = await create();
      await w.admin.b.post(`${base()}/${c.id}/archive`).expect(200);
      const ids = async (q: string) =>
        (await w.viewer.b.get(`${base()}${q}`).expect(200)).body.workflows
          .map((x: { id: string }) => x.id)
          .sort();
      expect(await ids('')).toEqual([a.id, b.id].sort());
      expect(await ids(`?projectId=${project.id}`)).toEqual([a.id]);
      expect(await ids('?enabled=true')).toEqual([a.id]);
      expect(await ids('?enabled=false')).toEqual([b.id]);
      expect(await ids('?archived=true')).toEqual([c.id]);
      expect(await ids(`?workspaceId=${randomUUID()}`)).toEqual([]);
    });

    it('never lists another organization’s workflows', async () => {
      await create();
      const theirs = await prisma.workflow.create({
        data: {
          organizationId: w.otherOrg.id,
          workspaceId: w.otherWorkspace.id,
          name: 'Theirs',
          triggerType: 'task.created',
          trigger: { type: 'task.created' },
          conditions: [],
          actions: [{ type: 'task.set_priority', priority: 'LOW' }],
          createdById: w.outsider.id,
        } as never,
      });
      const mine = (await w.admin.b.get(base()).expect(200)).body.workflows;
      expect(mine).toHaveLength(1);
      const theirsList = (await w.outsider.b.get(base(w.otherOrg.id)).expect(200)).body.workflows;
      expect(theirsList.map((x: { id: string }) => x.id)).toEqual([theirs.id]);
    });
  });

  // ================================================ authorization matrix
  describe('who may do what', () => {
    it('everyone in the organization may read; only owner and admin may change', async () => {
      const wf = await create();
      const ex = await mkRun(wf.id, [{ type: 'task.set_priority', priority: 'LOW' }]);
      for (const [name, user, mayManage] of roles()) {
        const reads = [
          user.b.get(base()),
          user.b.get(`${base()}/${wf.id}`),
          user.b.get(`${base()}/${wf.id}/executions`),
          user.b.get(`${base()}/${wf.id}/executions/${ex.id}`),
        ];
        for (const r of reads) expect([name, (await r).status]).toEqual([name, 200]);
        const writes = [
          user.b.post(base()).send(def({ name: `By ${name}` })),
          user.b.patch(`${base()}/${wf.id}`).send({ name: `Renamed by ${name}` }),
          user.b.post(`${base()}/${wf.id}/enable`),
          user.b.post(`${base()}/${wf.id}/disable`),
          user.b.post(`${base()}/dry-run`).send({ workflowId: wf.id }),
          user.b.post(`${base()}/${wf.id}/executions/${ex.id}/retry`),
        ];
        for (const r of writes) {
          const status = (await r).status;
          if (mayManage) expect([name, status]).not.toEqual([name, 403]);
          else expect([name, status]).toEqual([name, 403]);
        }
      }
      // the archive endpoint last (it is one-way)
      for (const [name, user, mayManage] of roles()) {
        const fresh = await create({ name: `For ${name}` });
        const status = (await user.b.post(`${base()}/${fresh.id}/archive`)).status;
        expect([name, status]).toEqual([name, mayManage ? 200 : 403]);
      }
    });

    it('refused changes change nothing', async () => {
      const wf = await create();
      await w.pm.b.patch(`${base()}/${wf.id}`).send({ name: 'Hacked' }).expect(403);
      await w.dev.b.post(`${base()}/${wf.id}/archive`).expect(403);
      expect(await prisma.workflow.findUniqueOrThrow({ where: { id: wf.id } })).toMatchObject({
        name: 'Auto triage',
        archivedAt: null,
      });
      expect(await prisma.auditLog.count({ where: { action: { startsWith: 'workflow.' } } })).toBe(
        1,
      ); // only the create
    });

    it('a person who is not a member, or not logged in, gets nothing', async () => {
      const wf = await create();
      for (const call of [
        (o: typeof w.outsider) => o.b.get(base()),
        (o: typeof w.outsider) => o.b.get(`${base()}/${wf.id}`),
        (o: typeof w.outsider) => o.b.post(base()).send(def()),
        (o: typeof w.outsider) => o.b.patch(`${base()}/${wf.id}`).send({ name: 'Mine' }),
        (o: typeof w.outsider) => o.b.post(`${base()}/${wf.id}/archive`),
        (o: typeof w.outsider) => o.b.post(`${base()}/dry-run`).send({ workflowId: wf.id }),
      ]) {
        expect([403, 404]).toContain((await call(w.outsider)).status);
      }
    });

    it('another organization’s admin cannot reach a workflow by its id, on any endpoint', async () => {
      const wf = await create();
      const ex = await mkRun(wf.id, [{ type: 'task.set_priority', priority: 'LOW' }]);
      const other = base(w.otherOrg.id); // their own organization, my workflow id
      const calls = [
        w.outsider.b.get(`${other}/${wf.id}`),
        w.outsider.b.patch(`${other}/${wf.id}`).send({ name: 'Mine now' }),
        w.outsider.b.post(`${other}/${wf.id}/enable`),
        w.outsider.b.post(`${other}/${wf.id}/archive`),
        w.outsider.b.get(`${other}/${wf.id}/executions`),
        w.outsider.b.get(`${other}/${wf.id}/executions/${ex.id}`),
        w.outsider.b.post(`${other}/${wf.id}/executions/${ex.id}/retry`),
        w.outsider.b.post(`${other}/dry-run`).send({ workflowId: wf.id }),
      ];
      for (const r of calls) expect((await r).status).toBe(404);
      // and my organization's route with their id of a foreign workflow is just as closed
      expect((await w.admin.b.get(`${base()}/${randomUUID()}`)).status).toBe(404);
      expect((await w.admin.b.get(`${base()}/not-a-uuid`)).status).toBe(400);
      expect(await prisma.workflow.findUniqueOrThrow({ where: { id: wf.id } })).toMatchObject({
        name: 'Auto triage',
        enabled: false,
        archivedAt: null,
      });
    });
  });

  // ================================================================ archive
  describe('archiving', () => {
    it('archives instead of deleting: switched off, history kept, one audit entry', async () => {
      const wf = await create({ enabled: true });
      const ex = await mkRun(wf.id, [{ type: 'task.set_priority', priority: 'LOW' }]);
      const res = await w.admin.b.post(`${base()}/${wf.id}/archive`).expect(200);
      expect(res.body.workflow).toMatchObject({ enabled: false });
      expect(res.body.workflow.archivedAt).toEqual(expect.any(String));
      const again = await w.admin.b.post(`${base()}/${wf.id}/archive`).expect(200);
      expect(again.body.workflow.archivedAt).toBe(res.body.workflow.archivedAt);
      expect(await audit('workflow.archived')).toHaveLength(1);
      const row = await prisma.workflow.findUniqueOrThrow({ where: { id: wf.id } });
      expect(row.archivedById).toBe(w.admin.id);
      // history is still there and readable
      const list = await w.viewer.b.get(`${base()}/${wf.id}/executions`).expect(200);
      expect(list.body.executions.map((e: { id: string }) => e.id)).toEqual([ex.id]);
      await w.viewer.b.get(`${base()}/${wf.id}/executions/${ex.id}`).expect(200);
      // there is no delete endpoint
      expect((await w.owner.b.delete(`${base()}/${wf.id}`)).status).toBe(404);
    });

    it('an archived workflow can never be edited, enabled or restored', async () => {
      const wf = await create();
      await w.admin.b.post(`${base()}/${wf.id}/archive`).expect(200);
      for (const call of [
        w.admin.b.patch(`${base()}/${wf.id}`).send({ name: 'Back' }),
        w.admin.b.patch(`${base()}/${wf.id}`).send({ enabled: true }),
        w.admin.b.post(`${base()}/${wf.id}/enable`),
      ])
        expect((await call).status).toBe(409);
      // even the database refuses
      await expect(
        prisma.workflow.update({ where: { id: wf.id }, data: { archivedAt: null } }),
      ).rejects.toThrow(/archived/);
      await expect(
        prisma.workflow.update({ where: { id: wf.id }, data: { name: 'x' } }),
      ).rejects.toThrow(/archived/);
      await expect(
        prisma.$executeRaw`UPDATE "workflows" SET "enabled" = true WHERE "id" = ${wf.id}::uuid`,
      ).rejects.toThrow();
      expect(await prisma.workflow.findUniqueOrThrow({ where: { id: wf.id } })).toMatchObject({
        enabled: false,
        name: 'Auto triage',
      });
    });

    it('an archived workflow does not run: the engine ignores it and a queued run is skipped', async () => {
      const wf = await create({ enabled: true });
      const queued = await mkRun(wf.id, [{ type: 'task.set_priority', priority: 'CRITICAL' }]);
      await w.admin.b.post(`${base()}/${wf.id}/archive`).expect(200);
      const engine = app.get(WorkflowEngine);
      const row = await prisma.workflow.findUniqueOrThrow({ where: { id: wf.id } });
      const match = await engine.matchingWorkflows(w.org.id, {
        version: 1,
        event: 'task.created',
        organizationId: w.org.id,
        workspaceId: w.workspace.id,
        projectId: project.id,
        taskId: task.id,
        actor: { kind: 'user', userId: w.member.id },
        chain: { depth: 0, ancestorWorkflowIds: [] },
      });
      expect(match.map((m) => m.id)).not.toContain(row.id);
      expect((await go(queued.id)).kind).toBe('skipped');
      expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).priority).toBe(
        'MEDIUM',
      );
      expect(
        (await prisma.workflowExecution.findUniqueOrThrow({ where: { id: queued.id } })).error,
      ).toBe('The workflow was archived');
    });
  });

  // ============================================================ executions
  describe('execution history', () => {
    it('pages through executions newest first, filters by status and caps the page', async () => {
      const wf = await create();
      const other = await create({ name: 'Other' });
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) {
        ids.push(
          (
            await mkRun(
              wf.id,
              [{ type: 'task.set_priority', priority: 'LOW' }],
              i % 2 ? { status: 'SUCCEEDED', finishedAt: new Date(), startedAt: new Date() } : {},
            )
          ).id,
        );
      }
      await mkRun(other.id, [{ type: 'task.set_priority', priority: 'LOW' }]);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const res: {
          body: { executions: { id: string; workflowId: string }[]; nextCursor: string | null };
        } = await w.viewer.b
          .get(`${base()}/${wf.id}/executions?limit=3${cursor ? `&before=${cursor}` : ''}`)
          .expect(200);
        res.body.executions.forEach((e) => expect(e.workflowId).toBe(wf.id));
        seen.push(...res.body.executions.map((e) => e.id));
        cursor = res.body.nextCursor;
      } while (cursor);
      expect(seen).toEqual([...ids].reverse());
      const done = await w.viewer.b
        .get(`${base()}/${wf.id}/executions?status=SUCCEEDED`)
        .expect(200);
      expect(done.body.executions).toHaveLength(3);
      for (const q of ['limit=0', 'limit=101', 'status=NOPE', 'before=x']) {
        expect((await w.viewer.b.get(`${base()}/${wf.id}/executions?${q}`)).status).toBe(400);
      }
    });

    it('shows step-by-step logs with clear statuses and failure reasons, and only safe facts', async () => {
      const wf = await create({ enabled: true });
      const ex = await mkRun(wf.id, [
        { type: 'task.add_comment', text: 'Private wording' },
        { type: 'task.assign', userId: w.outsider.id },
      ]);
      expect((await go(ex.id)).kind).toBe('failed');
      const res = await w.viewer.b.get(`${base()}/${wf.id}/executions/${ex.id}`).expect(200);
      expect(res.body.execution).toMatchObject({
        id: ex.id,
        status: 'FAILED',
        nextStep: 1,
        attempts: 1,
        taskId: task.id,
        projectId: project.id,
        error: 'Every assignee must be a member of this organization',
      });
      expect(res.body.retryable).toBe(true);
      expect(res.body.definition.actions).toHaveLength(2);
      expect(
        res.body.logs.map((l: { stepIndex: number; status: string; actionType: string }) => [
          l.stepIndex,
          l.status,
          l.actionType,
        ]),
      ).toEqual([
        [0, 'SUCCEEDED', 'task.add_comment'],
        [1, 'FAILED', 'task.assign'],
      ]);
      expect(res.body.logs[1].error).toBe('Every assignee must be a member of this organization');
      const text = JSON.stringify(res.body.logs);
      expect(text).not.toContain('Private wording'); // logs hold ids, not content
      expect(text).not.toMatch(/organizationId|idempotencyKey|stack/);
      expect(Object.keys(res.body.execution)).not.toContain('organizationId');
    });

    it('finds nothing through the wrong workflow, another organization or a made-up id', async () => {
      const wf = await create();
      const other = await create({ name: 'Other' });
      const ex = await mkRun(wf.id, [{ type: 'task.set_priority', priority: 'LOW' }]);
      expect((await w.admin.b.get(`${base()}/${other.id}/executions/${ex.id}`)).status).toBe(404);
      expect((await w.admin.b.get(`${base()}/${wf.id}/executions/${randomUUID()}`)).status).toBe(
        404,
      );
      expect((await w.admin.b.get(`${base()}/${randomUUID()}/executions`)).status).toBe(404);
      expect((await w.admin.b.post(`${base()}/${other.id}/executions/${ex.id}/retry`)).status).toBe(
        404,
      );
    });
  });

  // ================================================================== retry
  describe('manual retry', () => {
    const failedRun = async () => {
      const wf = await create({ enabled: true });
      const ex = await mkRun(wf.id, [
        { type: 'task.add_comment', text: 'Once only' },
        { type: 'task.assign', userId: w.outsider.id },
        { type: 'task.set_priority', priority: 'CRITICAL' },
      ]);
      expect((await go(ex.id)).kind).toBe('failed');
      return { wf, ex };
    };
    const url = (wfId: string, exId: string) => `${base()}/${wfId}/executions/${exId}/retry`;
    const comments = () => prisma.taskComment.count({ where: { taskId: task.id } });

    it('puts a failed run back in the queue at the failed step, and records it', async () => {
      const { wf, ex } = await failedRun();
      await prisma.outboxEvent.deleteMany();
      const res = await w.admin.b.post(url(wf.id, ex.id)).expect(200);
      expect(res.body.execution).toMatchObject({
        status: 'QUEUED',
        nextStep: 1,
        error: null,
        finishedAt: null,
      });
      const msgs = await prisma.outboxEvent.findMany({ where: { type: 'workflow.execution.run' } });
      expect(msgs).toHaveLength(1);
      expect(msgs[0]!.payload).toEqual({ executionId: ex.id, workflowId: wf.id });
      const [a] = await audit('workflow.execution_retried');
      expect(a).toMatchObject({ actorId: w.admin.id, targetId: ex.id });
      expect(a!.metadata).toMatchObject({ resumeAtStep: 1 });
    });

    it('resumes at the failed step and never repeats a finished one', async () => {
      const { wf, ex } = await failedRun();
      await w.admin.b.post(url(wf.id, ex.id)).expect(200);
      expect((await go(ex.id)).kind).toBe('failed'); // fails at the same step again
      expect(await comments()).toBe(1);
      // fix the cause, retry again
      await prisma.organizationMember.create({
        data: { organizationId: w.org.id, userId: w.outsider.id, role: 'MEMBER' },
      });
      try {
        await w.admin.b.post(url(wf.id, ex.id)).expect(200);
        expect((await go(ex.id)).kind).toBe('succeeded');
        expect(await comments()).toBe(1);
        const logs = await prisma.workflowExecutionLog.findMany({
          where: { executionId: ex.id },
          orderBy: [{ stepIndex: 'asc' }, { attempt: 'asc' }],
        });
        expect(logs.map((l) => [l.stepIndex, l.status])).toEqual([
          [0, 'SUCCEEDED'],
          [1, 'FAILED'],
          [1, 'FAILED'],
          [1, 'SUCCEEDED'],
          [2, 'SUCCEEDED'],
        ]);
        expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).priority).toBe(
          'CRITICAL',
        );
      } finally {
        await prisma.organizationMember.deleteMany({
          where: { userId: w.outsider.id, organizationId: w.org.id },
        });
      }
    });

    it('allows only FAILED runs', async () => {
      const wf = await create({ enabled: true });
      for (const status of ['QUEUED', 'SUCCEEDED', 'SKIPPED'] as const) {
        const ex = await mkRun(
          wf.id,
          [{ type: 'task.set_priority', priority: 'LOW' }],
          status === 'QUEUED' ? {} : { status, startedAt: new Date(), finishedAt: new Date() },
        );
        const res = await w.admin.b.post(url(wf.id, ex.id));
        expect([status, res.status]).toEqual([status, 409]);
        expect(
          (await prisma.workflowExecution.findUniqueOrThrow({ where: { id: ex.id } })).status,
        ).toBe(status);
      }
      expect(await prisma.outboxEvent.count({ where: { type: 'workflow.execution.run' } })).toBe(0);
    });

    it('a double click or two admins at once queue it only once', async () => {
      const { wf, ex } = await failedRun();
      await prisma.outboxEvent.deleteMany();
      const results = await Promise.all(
        [w.admin, w.owner, w.admin, w.owner].map((u) => u.b.post(url(wf.id, ex.id))),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
      expect(await prisma.outboxEvent.count({ where: { type: 'workflow.execution.run' } })).toBe(1);
    });

    it('checks the workflow and scope as they are now, and leaves the run FAILED when refused', async () => {
      const refused = async (
        setup: () => Promise<unknown>,
        undo: () => Promise<unknown>,
        message: RegExp,
      ) => {
        const { wf, ex } = await failedRun();
        await setup();
        try {
          const res = await w.admin.b.post(url(wf.id, ex.id));
          expect([res.status, res.body.message]).toEqual([409, expect.stringMatching(message)]);
          expect(
            await prisma.workflowExecution.findUniqueOrThrow({ where: { id: ex.id } }),
          ).toMatchObject({ status: 'FAILED', nextStep: 1 });
          expect(
            await prisma.outboxEvent.count({ where: { type: 'workflow.execution.run' } }),
          ).toBe(0);
        } finally {
          await undo();
        }
      };
      await refused(
        () => prisma.workflow.updateMany({ data: { enabled: false } }),
        () => Promise.resolve(),
        /Switch the workflow on/,
      );
      await prisma.workflow.deleteMany();
      await refused(
        () =>
          prisma.project.update({ where: { id: project.id }, data: { archivedAt: new Date() } }),
        () => prisma.project.update({ where: { id: project.id }, data: { archivedAt: null } }),
        /project is archived/,
      );
      await prisma.workflow.deleteMany();
      await refused(
        () => prisma.task.delete({ where: { id: task.id } }),
        async () => {
          task = await mkTask(w.member, w.org.id, project.id);
        },
        /task no longer exists/,
      );
      await prisma.workflow.deleteMany();
    });

    it('refuses a run of an archived workflow', async () => {
      const { wf, ex } = await failedRun();
      await w.admin.b.post(`${base()}/${wf.id}/archive`).expect(200);
      const res = await w.admin.b.post(url(wf.id, ex.id));
      expect([res.status, res.body.message]).toEqual([409, 'The workflow is archived']);
      const detail = await w.viewer.b.get(`${base()}/${wf.id}/executions/${ex.id}`).expect(200);
      expect(detail.body.retryable).toBe(false);
    });

    it('refuses a run whose saved event points outside the workflow’s scope', async () => {
      const other = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      const elsewhere = await mkTask(w.member, w.org.id, other.id);
      const wf = await create({ enabled: true, projectId: project.id });
      const ex = await mkRun(wf.id, [{ type: 'task.set_priority', priority: 'LOW' }], {
        status: 'FAILED',
        error: 'x',
        startedAt: new Date(),
        finishedAt: new Date(),
        attempts: 1,
        context: {
          version: 1,
          event: 'task.created',
          organizationId: w.org.id,
          workspaceId: w.workspace.id,
          projectId: other.id,
          taskId: elsewhere.id,
          actor: { kind: 'user', userId: w.member.id },
          chain: { depth: 0, ancestorWorkflowIds: [] },
        },
      });
      const res = await w.admin.b.post(url(wf.id, ex.id));
      expect([res.status, res.body.message]).toEqual([
        409,
        'The task is outside the workflow’s scope',
      ]);
    });
  });

  // ================================================================ dry run
  describe('dry run', () => {
    const dry = (body: Body, user = w.admin) => user.b.post(`${base()}/dry-run`).send(body);
    const counts = async () => ({
      workflows: await prisma.workflow.count(),
      executions: await prisma.workflowExecution.count(),
      logs: await prisma.workflowExecutionLog.count(),
      outbox: await prisma.outboxEvent.count(),
      audit: await prisma.auditLog.count(),
      activity: await prisma.activity.count(),
      history: await prisma.taskHistory.count(),
      comments: await prisma.taskComment.count(),
      tasks: JSON.stringify(
        await prisma.task.findMany({
          orderBy: { id: 'asc' },
          include: { assignees: true, labels: true },
        }),
      ),
    });
    const full = (over: Body = {}) => ({
      definition: {
        workspaceId: w.workspace.id,
        trigger: { type: 'task.created' },
        conditions: [{ type: 'task.is_unassigned' }],
        actions: [
          { type: 'task.set_status', status: 'IN_PROGRESS' },
          { type: 'task.add_comment', text: 'Hi' },
        ],
        ...over,
      },
      taskId: task.id,
    });

    it('says what would happen, and changes absolutely nothing', async () => {
      const wf = await create({ enabled: true });
      const spy = jest.spyOn(registry, 'get');
      const before = await counts();
      const res = await dry(full()).expect(200);
      expect(res.body).toMatchObject({
        dryRun: true,
        outcome: 'would_run',
        issues: [],
        scope: { ok: true },
        trigger: { result: 'match' },
        conditions: [{ type: 'task.is_unassigned', passed: true }],
        actions: [
          { step: 0, type: 'task.set_status', wouldChange: true },
          { step: 1, type: 'task.add_comment', wouldChange: true },
        ],
      });
      expect(res.body.notes[0]).toMatch(/Nothing was changed/);
      expect((await dry({ workflowId: wf.id, taskId: task.id })).body.outcome).toBe('would_run');
      expect(await counts()).toEqual(before);
      expect(spy).not.toHaveBeenCalled(); // no action handler was even looked up
    });

    it('writes nothing for every kind of answer, including failures', async () => {
      const wf = await create({ enabled: true });
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      const theirTask = await mkTask(w.outsider, w.otherOrg.id, theirProject.id);
      const before = await counts();
      const bodies: Body[] = [
        full(),
        { ...full(), taskId: undefined },
        full({ actions: [] }),
        full({ trigger: { type: 'nope' } }),
        full({ workspaceId: w.otherWorkspace.id }),
        { ...full(), taskId: theirTask.id },
        { ...full(), taskId: randomUUID() },
        { workflowId: wf.id },
        { workflowId: randomUUID() },
        {},
        { workflowId: wf.id, definition: full().definition },
        full({ actions: [{ type: 'task.assign', userId: w.outsider.id }] }),
      ];
      for (const b of bodies) await dry(b);
      expect(await counts()).toEqual(before);
    });

    it('reports a failing condition, a non-matching trigger and a task outside the scope', async () => {
      await w.pm.b
        .put(`${API}/organizations/${w.org.id}/tasks/${task.id}/assignees`)
        .send({ userIds: [w.dev.id] })
        .expect(200);
      let res = await dry(full()).expect(200);
      expect(res.body.outcome).toBe('would_not_run');
      expect(res.body.conditions[0]).toMatchObject({ passed: false });
      res = await dry({
        definition: {
          ...full().definition,
          conditions: [],
          trigger: { type: 'task.status_changed', to: 'COMPLETED' },
        },
        taskId: task.id,
        event: { from: 'TODO', to: 'IN_REVIEW' },
      }).expect(200);
      expect(res.body).toMatchObject({ outcome: 'would_not_run', trigger: { result: 'no_match' } });
      res = await dry({
        definition: {
          ...full().definition,
          conditions: [],
          trigger: { type: 'task.status_changed', to: 'COMPLETED' },
        },
        taskId: task.id,
        event: { from: 'TODO', to: 'COMPLETED' },
      }).expect(200);
      expect(res.body).toMatchObject({ outcome: 'would_run', trigger: { result: 'match' } });
      res = await dry({
        definition: {
          ...full().definition,
          conditions: [],
          trigger: { type: 'task.status_changed', to: 'COMPLETED' },
        },
        taskId: task.id,
      }).expect(200);
      expect(res.body).toMatchObject({ outcome: 'incomplete', trigger: { result: 'not_checked' } });
      const other = await mkProject(w.pm, w.org.id, w.workspace.id, 'Beta');
      const elsewhere = await mkTask(w.member, w.org.id, other.id);
      res = await dry({
        definition: { ...full().definition, projectId: project.id },
        taskId: elsewhere.id,
      }).expect(200);
      expect(res.body).toMatchObject({ outcome: 'would_not_run', scope: { ok: false } });
    });

    it('shows when an action would change nothing', async () => {
      const res = await dry(
        full({
          conditions: [],
          actions: [
            { type: 'task.set_status', status: 'TODO' },
            { type: 'task.set_priority', priority: 'MEDIUM' },
          ],
        }),
      ).expect(200);
      expect(res.body.actions.map((a: { wouldChange: boolean }) => a.wouldChange)).toEqual([
        false,
        false,
      ]);
    });

    it('returns problems in the result (not as an error) for an invalid definition', async () => {
      const cases: [Body, RegExp][] = [
        [full({ actions: [] }), /at least one action/i],
        [full({ trigger: { type: 'x' } }), /./],
        [full({ actions: [{ type: 'task.assign', userId: w.outsider.id }] }), /not a member/],
        [full({ workspaceId: w.otherWorkspace.id }), /Workspace not found/],
        [full({ projectId: randomUUID() }), /Project not found/],
      ];
      for (const [body, message] of cases) {
        const res = await dry(body).expect(200);
        expect(res.body.outcome).toBe('invalid');
        expect(res.body.issues.length).toBeGreaterThan(0);
        expect(JSON.stringify(res.body.issues)).toMatch(message);
      }
    });

    it('notes a switched-off or archived workflow, and refuses bad requests and foreign tasks', async () => {
      const wf = await create();
      let res = await dry({ workflowId: wf.id, taskId: task.id }).expect(200);
      expect(res.body.outcome).toBe('would_not_run');
      expect(res.body.notes.join(' ')).toMatch(/switched off/);
      await w.admin.b.post(`${base()}/${wf.id}/archive`).expect(200);
      res = await dry({ workflowId: wf.id, taskId: task.id }).expect(200);
      expect(res.body.notes.join(' ')).toMatch(/archived/);
      for (const bad of [
        {},
        { workflowId: 'x' },
        { ...full(), extra: 1 },
        { workflowId: wf.id, definition: full().definition },
        { definition: { ...full().definition, extra: 1 } },
      ]) {
        expect((await dry(bad)).status).toBe(400);
      }
      const theirProject = await mkProject(
        w.outsider,
        w.otherOrg.id,
        w.otherWorkspace.id,
        'Theirs',
      );
      const theirTask = await mkTask(w.outsider, w.otherOrg.id, theirProject.id);
      expect((await dry({ ...full(), taskId: theirTask.id })).status).toBe(404);
    });
  });
});
