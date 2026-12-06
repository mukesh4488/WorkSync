import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import type { Env } from './config/env';
import { OutboxDispatcher } from './queue/outbox-dispatcher';
import { OutboxWorker } from './queue/outbox-worker';
import { WorkerHealthServer } from './queue/worker-health';
import { WorkflowRecovery } from './workflows/workflow-recovery.service';

/**
 * The background worker: the same code base as the API, started without a web server. It hands
 * stored outbox messages to the job queue and runs the handlers (GitHub events now, workflow
 * automation and notifications later). Run as many copies as needed; they never double up.
 */
async function bootstrap(): Promise<void> {
  process.env.WORKSYNC_SERVICE = 'worker'; // the log lines name this process (see app.module.ts)
  const app = await NestFactory.createApplicationContext(AppModule, { bufferLogs: true });
  const logger = app.get(Logger);
  app.useLogger(logger);
  app.enableShutdownHooks(); // stop cleanly on Ctrl+C / deploy: finish the running job first

  if (!app.get<ConfigService<Env, true>>(ConfigService).get('REDIS_URL', { infer: true })) {
    logger.error('REDIS_URL is not set: the worker needs Redis. See docs/SETUP_GUIDE.md.');
    await app.close();
    process.exit(1);
  }
  app.get(OutboxWorker).start();
  app.get(OutboxDispatcher).startBackground();
  app.get(WorkflowRecovery).startBackground(); // re-queues executions whose job was lost
  app.get(WorkerHealthServer).start(); // GET /health for the container health check
  logger.log('WorkSync worker is running');
}

void bootstrap();
