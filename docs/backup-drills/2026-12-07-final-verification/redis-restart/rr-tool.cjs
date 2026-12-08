// Runs INSIDE the production worker image (`docker compose run … worker /tmp/rr-tool.cjs <command>`), with the
// stack's own environment, against the stack's real PostgreSQL and Redis. It uses the application's compiled
// classes. It never starts a queue worker: it only dispatches, inspects and (for `setup`) prepares test data.
//   setup <ownerEmail> <devEmail>   membership, GitHub test repository (secret printed once, to a scratch file)
//   dispatch                        outbox → queue hand-over only (no worker), prints how many
//   states                          every outbox row + the queue's view of its job + queue counts
//   effects                         the effects people see: notifications, GitHub events and links, executions, comments
// The application applies this default in its configuration validation, which this tool does not run.
process.env.QUEUE_PREFIX ??= 'worksync';
const app = '/app/apps/api/dist';
const { ConfigService } = require('/app/node_modules/@nestjs/config');
const { randomBytes, randomUUID } = require('node:crypto');
const { PrismaService } = require(app + '/prisma/prisma.service');
const { QueueConfig } = require(app + '/queue/queue.config');
const { QueueConnection } = require(app + '/queue/queue-connection');
const { OutboxDispatcher } = require(app + '/queue/outbox-dispatcher');
const { TokenCrypto } = require(app + '/github/token-crypto');

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const env = new ConfigService(process.env);
  const prisma = new PrismaService(env);
  await prisma.$connect();
  const config = new QueueConfig(env);
  const conn = new QueueConnection(config);
  try {
    if (cmd === 'setup') {
      const owner = await prisma.user.findFirstOrThrow({ where: { email: args[0] } });
      const dev = await prisma.user.findFirstOrThrow({ where: { email: args[1] } });
      const member = await prisma.organizationMember.findFirstOrThrow({
        where: { userId: owner.id },
      });
      const orgId = member.organizationId;
      await prisma.organizationMember.upsert({
        where: { organizationId_userId: { organizationId: orgId, userId: dev.id } },
        update: {},
        create: { organizationId: orgId, userId: dev.id, role: 'DEVELOPER' },
      });
      const workspace = await prisma.workspace.findFirstOrThrow({
        where: { organizationId: orgId },
      });
      const crypto = new TokenCrypto(process.env.GITHUB_TOKEN_ENCRYPTION_KEY);
      const integration = await prisma.gitHubIntegration.create({
        data: {
          organizationId: orgId,
          connectedById: owner.id,
          githubUserId: '1',
          githubLogin: 'octo',
          accessTokenEnc: crypto.encrypt('test-token', `github-token:${orgId}`),
        },
      });
      const repoId = randomUUID();
      const secret = randomBytes(32).toString('hex');
      await prisma.gitHubRepository.create({
        data: {
          id: repoId,
          organizationId: orgId,
          integrationId: integration.id,
          workspaceId: workspace.id,
          githubRepoId: '4242',
          fullName: 'acme/restart-drill',
          webhookSecretEnc: crypto.encrypt(secret, `github-webhook:${orgId}:${repoId}`),
        },
      });
      console.log(
        JSON.stringify({
          orgId,
          workspaceId: workspace.id,
          ownerId: owner.id,
          devId: dev.id,
          repoId,
          secret,
        }),
      );
    } else if (cmd === 'dispatch') {
      const dispatcher = new OutboxDispatcher(prisma, conn, config);
      let total = 0;
      for (let n; (n = await dispatcher.dispatchBatch()) > 0;) total += n;
      console.log(JSON.stringify({ dispatched: total }));
    } else if (cmd === 'states') {
      const rows = await prisma.outboxEvent.findMany({
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      const out = [];
      for (const r of rows) {
        const job = await conn.queue.getJob(r.id);
        out.push({
          id: r.id,
          type: r.type,
          status: r.status,
          attempts: r.attempts,
          lastError: r.lastError,
          lockedBy: r.lockedBy ? 'set' : null,
          dispatchedAt: r.dispatchedAt,
          completedAt: r.completedAt,
          redisJob: job ? await job.getState() : 'absent',
        });
      }
      const counts = await conn.queue.getJobCounts(
        'waiting',
        'delayed',
        'active',
        'completed',
        'failed',
      );
      console.log(JSON.stringify({ at: new Date().toISOString(), counts, rows: out }));
    } else if (cmd === 'effects') {
      const g = (rows, key) => Object.fromEntries(rows.map((r) => [r[key], r._count._all]));
      console.log(
        JSON.stringify({
          notifications: await prisma.notification.count({ where: { type: 'TASK_ASSIGNED' } }),
          githubEvents: g(
            await prisma.gitHubEvent.groupBy({ by: ['status'], _count: { _all: true } }),
            'status',
          ),
          githubLinks: await prisma.taskGitHubLink.count(),
          workflowExecutions: g(
            await prisma.workflowExecution.groupBy({ by: ['status'], _count: { _all: true } }),
            'status',
          ),
          comments: await prisma.taskComment.count(),
          tasks: await prisma.task.count(),
        }),
      );
    } else {
      throw new Error('unknown command');
    }
  } finally {
    await conn.onApplicationShutdown();
    await prisma.$disconnect();
  }
}
main().catch((e) => {
  console.error(String(e && e.stack ? e.stack : e));
  process.exit(1);
});
