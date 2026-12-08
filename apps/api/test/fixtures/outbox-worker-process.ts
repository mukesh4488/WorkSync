/**
 * A real, separate worker process for the outbox tests, so a test can kill it (SIGKILL), freeze it
 * (SIGSTOP) or run several of them at once against the same PostgreSQL and Redis. The pieces are
 * built by hand (no Nest container) with the same classes the API uses.
 *
 *   node --import tsx outbox-worker-process.ts <mode>
 *     hang           the handler prints "STARTED <id> <attempt>" and never finishes
 *     fail-then-hang attempt 1 throws, every later attempt behaves like `hang`
 *     work           the handler logs start, waits WORK_MS, makes its "effect", logs the end: rows of
 *                    table `mw_log` (message, worker NAME, event) that the test reads afterwards
 *     claim-race     no queue worker: when the file RACE_GO_FILE appears (it holds a clock time T0), tries to
 *                    claim every id listed in the file RACE_IDS_FILE, ten at a time, batch k at T0 + 15 ms * k,
 *                    and prints "WON <id>" or "LOST <id>" for each claim
 *
 * Settings come from the environment (DATABASE_URL, REDIS_URL, QUEUE_PREFIX, LEASE_MS, LOCK_MS,
 * STALLED_MS, NAME, WORK_MS).
 */
import { existsSync, readFileSync } from 'node:fs';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../src/prisma/prisma.service';
import { OutboxHandlerRegistry } from '../../src/queue/outbox-handlers';
import { OutboxWorker } from '../../src/queue/outbox-worker';
import { QueueConfig } from '../../src/queue/queue.config';
import { QueueConnection } from '../../src/queue/queue-connection';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const mode = process.argv[2] ?? 'hang';
  const name = process.env.NAME ?? `w${process.pid}`;
  const env = new ConfigService(process.env as never);
  const prisma = new PrismaService(env as never);
  await prisma.$connect();
  const config = new QueueConfig(env as never);
  config.leaseMs = Number(process.env.LEASE_MS ?? 600);
  config.lockDurationMs = Number(process.env.LOCK_MS ?? 300);
  config.stalledIntervalMs = Number(process.env.STALLED_MS ?? 200);
  const registry = new OutboxHandlerRegistry();
  const log = (message: string, ev: string) =>
    prisma.$executeRaw`INSERT INTO "mw_log" ("message", "worker", "ev") VALUES (${message}, ${name}, ${ev})`;
  registry.register('test.event', async (m) => {
    if (mode === 'work') {
      await log(m.id, 'start');
      await sleep(Number(process.env.WORK_MS ?? 100));
      await log(m.id, 'effect');
      await log(m.id, 'end');
      return;
    }
    if (mode === 'fail-then-hang' && m.attempt === 1) throw new Error('first attempt fails');
    process.stdout.write(`STARTED ${m.id} ${m.attempt}\n`);
    await new Promise<never>(() => undefined); // never finishes: this process is killed instead
  });
  const worker = new OutboxWorker(prisma, registry, new QueueConnection(config), config);
  if (mode === 'claim-race') {
    const ids = JSON.parse(readFileSync(process.env.RACE_IDS_FILE!, 'utf8')) as string[];
    const go = process.env.RACE_GO_FILE!;
    process.stdout.write('READY\n');
    while (!existsSync(go)) await sleep(1);
    // The go file holds a clock time T0 (ms). Batch k of ten is fired at T0 + k * 15 ms by every process,
    // so all of them try the same ten messages at the same moment, however the machine schedules them.
    const t0 = Number(readFileSync(go, 'utf8'));
    const claim = (worker as unknown as { claim(id: string): Promise<unknown> }).claim.bind(worker);
    for (let i = 0; i < ids.length; i += 10) {
      const at = t0 + (i / 10) * 15;
      while (Date.now() < at) await sleep(0);
      await Promise.all(
        ids.slice(i, i + 10).map(async (id) => {
          process.stdout.write(`${(await claim(id)) ? 'WON' : 'LOST'} ${id}\n`);
        }),
      );
    }
    process.stdout.write('DONE\n');
    await prisma.$disconnect();
    process.exit(0);
  }
  worker.start();
  process.stdout.write('READY\n');
}

void main();
