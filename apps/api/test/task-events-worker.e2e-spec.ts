import './queue-test-env';
import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { OutboxDispatcher } from '../src/queue/outbox-dispatcher';
import { OutboxHandlerRegistry } from '../src/queue/outbox-handlers';
import { OutboxWorker } from '../src/queue/outbox-worker';
import { QueueConnection } from '../src/queue/queue-connection';
import { createTestApp, resetDatabase } from './helpers';
import { API, buildWorld, mkProject, mkTask, resetProjectData, World } from './project-helpers';

const until = async (check: () => Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting');
};

/** Task events travel through the Phase 9 queue and worker without being marked FAILED. */
describe('Task events and the worker (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: World;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(app);
    w = await buildWorld(app);
    app.get(OutboxWorker).start();
  });
  afterAll(async () => {
    await app.get(OutboxWorker).stop();
    await app.get(QueueConnection).queue.obliterate({ force: true });
    await app.close();
  });

  it('has a handler for each task event type (so none is rejected as unknown)', () => {
    const registry = app.get(OutboxHandlerRegistry);
    for (const type of ['task.created', 'task.status_changed', 'task.assigned']) {
      expect(registry.get(type)).toBeDefined();
    }
    expect(registry.get('github.event.received')).toBeDefined(); // GitHub is untouched
  });

  it('dispatches and processes real task events to the end', async () => {
    await resetProjectData(app);
    await prisma.outboxEvent.deleteMany();
    const project = await mkProject(w.pm, w.org.id, w.workspace.id, 'Alpha');
    const t = await mkTask(w.member, w.org.id, project.id, { assigneeIds: [w.dev.id] });
    await w.dev.b
      .patch(`${API}/organizations/${w.org.id}/tasks/${t.id}`)
      .send({ status: 'IN_PROGRESS' })
      .expect(200);
    // created, assigned, status changed, and the notification for the assignment (Phase 11)
    expect(await prisma.outboxEvent.count({ where: { status: 'PENDING' } })).toBe(4);

    await app.get(OutboxDispatcher).dispatchBatch();
    await until(
      async () => (await prisma.outboxEvent.count({ where: { attempts: { gt: 0 } } })) === 4,
    );
    await until(
      async () =>
        (await prisma.outboxEvent.count({
          where: { status: 'COMPLETED', lastError: null, attempts: 1 },
        })) === 4,
    );
    expect(await prisma.outboxEvent.count({ where: { status: 'COMPLETED' } })).toBe(4);
    expect(await prisma.outboxEvent.count({ where: { status: 'FAILED' } })).toBe(0);
  });
});
