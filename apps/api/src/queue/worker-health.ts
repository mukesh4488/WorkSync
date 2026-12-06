import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createServer, type Server } from 'node:http';
import type { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxDispatcher } from './outbox-dispatcher';
import { OutboxWorker } from './outbox-worker';
import { QueueConfig } from './queue.config';
import { QueueConnection } from './queue-connection';

export interface WorkerHealthInput {
  databaseUp: boolean;
  redisUp: boolean;
  queueWorkerRunning: boolean;
  /** When the dispatcher last finished a round (ms since epoch), or null if none has yet. */
  lastRoundAt: number | null;
  startedAt: number;
  now: number;
  /** The dispatcher runs every second; if it has been quiet this long the worker is stuck. */
  maxQuietMs: number;
}

export interface WorkerHealth {
  service: 'worker';
  status: 'ok' | 'unavailable';
  checks: {
    database: 'up' | 'down';
    redis: 'up' | 'down';
    queueWorker: 'running' | 'stopped';
    dispatcher: 'active' | 'stale';
  };
  /** Milliseconds since the dispatcher last finished a round (null before the first one). */
  lastDispatchAgoMs: number | null;
}

/**
 * Healthy means: the database and Redis answer, the queue worker is running and the dispatcher
 * has finished a round recently. Before its first round the worker gets the same time allowance,
 * counted from start-up.
 */
export function evaluateWorkerHealth(input: WorkerHealthInput): WorkerHealth {
  const reference = input.lastRoundAt ?? input.startedAt;
  const active = input.now - reference <= input.maxQuietMs;
  const checks: WorkerHealth['checks'] = {
    database: input.databaseUp ? 'up' : 'down',
    redis: input.redisUp ? 'up' : 'down',
    queueWorker: input.queueWorkerRunning ? 'running' : 'stopped',
    dispatcher: active ? 'active' : 'stale',
  };
  const ok =
    input.databaseUp && input.redisUp && input.queueWorkerRunning && checks.dispatcher === 'active';
  return {
    service: 'worker',
    status: ok ? 'ok' : 'unavailable',
    checks,
    lastDispatchAgoMs:
      input.lastRoundAt === null ? null : Math.max(0, input.now - input.lastRoundAt),
  };
}

/**
 * A tiny HTTP endpoint for the background worker, which has no web server of its own:
 * `GET /health` answers 200 when the worker is healthy and 503 when it is not. The container
 * health check calls it; it is not published outside the container.
 */
@Injectable()
export class WorkerHealthServer implements OnApplicationShutdown {
  private readonly log = new Logger(WorkerHealthServer.name);
  private server: Server | null = null;
  private readonly startedAt = Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: QueueConnection,
    private readonly dispatcher: OutboxDispatcher,
    private readonly worker: OutboxWorker,
    private readonly queueConfig: QueueConfig,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async check(nowOverride?: number): Promise<WorkerHealth> {
    const databaseUp = await this.prisma.$queryRaw`SELECT 1`.then(
      () => true,
      () => false,
    );
    const redisUp = await this.connection.ping();
    // Read the clock after the awaits: a dispatcher round can finish while the checks run.
    const now = nowOverride ?? Date.now();
    return evaluateWorkerHealth({
      databaseUp,
      redisUp,
      queueWorkerRunning: this.worker.isRunning(),
      lastRoundAt: this.dispatcher.lastRoundAt,
      startedAt: this.startedAt,
      now,
      maxQuietMs: Math.max(30_000, this.queueConfig.pollMs * 30),
    });
  }

  /**
   * Starts listening (WORKER_HEALTH_PORT; 0 = off). A port clash is logged, not fatal. Tests pass
   * `portOverride` (0 there means "any free port").
   */
  start(portOverride?: number): void {
    const port = portOverride ?? this.config.get('WORKER_HEALTH_PORT', { infer: true });
    if (this.server || (portOverride === undefined && port === 0)) return;
    const address = this.config.get('WORKER_HEALTH_ADDRESS', { infer: true });
    this.server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      if (req.method !== 'GET' || path !== '/health') {
        res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"status":"not_found"}');
        return;
      }
      void this.check().then(
        (health) => {
          res
            .writeHead(health.status === 'ok' ? 200 : 503, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            })
            .end(JSON.stringify(health));
        },
        () => res.writeHead(503).end('{"status":"unavailable"}'),
      );
    });
    this.server.on('error', (error) =>
      this.log.error(`Worker health endpoint could not listen on ${address}:${port}: ${error}`),
    );
    this.server.listen(port, address, () =>
      this.log.log(`Worker health endpoint on http://${address}:${port}/health`),
    );
  }

  /** The port actually bound (useful when WORKER_HEALTH_PORT would be 0 in tests). */
  get boundPort(): number | null {
    const a = this.server?.address();
    return a && typeof a === 'object' ? a.port : null;
  }

  onApplicationShutdown(): void {
    this.server?.close();
    this.server = null;
  }
}
