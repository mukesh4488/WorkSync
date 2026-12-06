import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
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
  private readonly log = new Logger(QueueConnection.name);
  private lastErrorLoggedAt = 0;

  constructor(private readonly config: QueueConfig) {}

  /** A new Redis connection (BullMQ workers need their own, with no per-request retry limit). */
  newConnection(): IORedis {
    if (!this.config.redisUrl) {
      throw new ServiceUnavailableException('Background jobs are not configured (REDIS_URL)');
    }
    const client = new IORedis(this.config.redisUrl, { maxRetriesPerRequest: null });
    // Without a listener ioredis prints every reconnect error as plain multi-line text. Log one
    // structured line (at most one per 30 seconds) instead; the connection keeps retrying.
    client.on('error', (error: Error) => this.logRedisError(error));
    return client;
  }

  private logRedisError(error: Error): void {
    const now = Date.now();
    if (now - this.lastErrorLoggedAt < 30_000) return;
    this.lastErrorLoggedAt = now;
    this.log.warn(`Redis connection error: ${error.message}`);
  }

  get queue(): Queue {
    if (!this.queueInstance) {
      this.redis = this.newConnection();
      this.queueInstance = new Queue(this.config.queueName, {
        connection: this.redis,
        prefix: this.config.prefix,
      });
      // BullMQ otherwise prints the same errors with console.error.
      this.queueInstance.on('error', (error) => this.logRedisError(error));
    }
    return this.queueInstance;
  }

  /** Is Redis answering? For health checks: false when it is not configured or does not reply in time. */
  async ping(timeoutMs = 2_000): Promise<boolean> {
    try {
      void this.queue; // makes sure the shared Redis connection exists
      const client = this.redis;
      if (!client) return false;
      const answer = await Promise.race([
        client.ping(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Redis did not answer in time')), timeoutMs).unref(),
        ),
      ]);
      return answer === 'PONG';
    } catch {
      return false;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queueInstance?.close();
    this.redis?.disconnect();
    this.queueInstance = null;
    this.redis = null;
  }
}
