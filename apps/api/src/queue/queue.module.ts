import { Module } from '@nestjs/common';
import { OutboxDispatcher } from './outbox-dispatcher';
import { OutboxHandlerRegistry } from './outbox-handlers';
import { OutboxService } from './outbox.service';
import { OutboxWorker } from './outbox-worker';
import { QueueConnection } from './queue-connection';
import { QueueConfig } from './queue.config';
import { WorkerHealthServer } from './worker-health';

@Module({
  providers: [
    QueueConfig,
    QueueConnection,
    OutboxService,
    OutboxHandlerRegistry,
    OutboxDispatcher,
    OutboxWorker,
    WorkerHealthServer,
  ],
  exports: [
    OutboxService,
    OutboxHandlerRegistry,
    OutboxDispatcher,
    OutboxWorker,
    QueueConfig,
    WorkerHealthServer,
  ],
})
export class QueueModule {}
