import { Injectable, OnApplicationShutdown, ServiceUnavailableException } from '@nestjs/common';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { QueueConfig } from './queue.config';

/**
 * Opens Redis only when something actually needs it, so the API (and tests that never queue
 * anything) work without it. One shared connection for the queue; workers make their own.
 */
@Injectable()
export class QueueConnection implements OnApplicationShutdown {
  private redis: IORedis | null = null;
  private queueInstance: Queue | null = null;

  constructor(private readonly config: QueueConfig) {}

  /** A new Redis connection (BullMQ workers need their own, with no per-request retry limit). */
  newConnection(): IORedis {
    if (!this.config.redisUrl) {
      throw new ServiceUnavailableException('Background jobs are not configured (REDIS_URL)');
    }
    return new IORedis(this.config.redisUrl, { maxRetriesPerRequest: null });
  }

  get queue(): Queue {
    if (!this.queueInstance) {
      this.redis = this.newConnection();
      this.queueInstance = new Queue(this.config.queueName, {
        connection: this.redis,
        prefix: this.config.prefix,
      });
    }
    return this.queueInstance;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queueInstance?.close();
    this.redis?.disconnect();
    this.queueInstance = null;
    this.redis = null;
  }
}
