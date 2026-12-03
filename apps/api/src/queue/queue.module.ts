import { Module } from '@nestjs/common';
import { OutboxDispatcher } from './outbox-dispatcher';
import { OutboxHandlerRegistry } from './outbox-handlers';
import { OutboxService } from './outbox.service';
import { OutboxWorker } from './outbox-worker';
import { QueueConnection } from './queue-connection';
import { QueueConfig } from './queue.config';

@Module({
  providers: [
    QueueConfig,
    QueueConnection,
    OutboxService,
    OutboxHandlerRegistry,
    OutboxDispatcher,
    OutboxWorker,
  ],
  exports: [OutboxService, OutboxHandlerRegistry, OutboxDispatcher, OutboxWorker, QueueConfig],
})
export class QueueModule {}
