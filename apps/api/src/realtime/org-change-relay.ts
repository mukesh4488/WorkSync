import { Global, Injectable, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import type { NotificationCreatedEvent, OrgChangedEvent } from '@worksync/shared';
import IORedis from 'ioredis';
import type { Env } from '../config/env';
import { RealtimeService } from './realtime.service';

const relayedNotification = z.strictObject({
  recipientId: z.uuid(),
  organizationId: z.uuid(),
  notificationId: z.uuid(),
});
const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * The live connections belong to the API process, but some changes happen in the background
 * worker (a merged pull request completing a task). The worker cannot talk to browsers itself,
 * so it drops a short "something changed" note on a Redis channel and the API forwards it.
 * Like every hint, the note holds ids only; clients re-read data through the normal REST API.
 * Without Redis, background changes simply show up at the next refresh.
 */
@Injectable()
export class OrgChangeRelay implements OnApplicationShutdown {
  private readonly log = new Logger(OrgChangeRelay.name);
  private readonly url: string | undefined;
  private readonly channel: string;
  private readonly notificationChannel: string;
  private publisher: IORedis | null = null;
  private subscriber: IORedis | null = null;

  constructor(
    config: ConfigService<Env, true>,
    private readonly realtime: RealtimeService,
  ) {
    this.url = config.get('REDIS_URL', { infer: true });
    const prefix = config.get('QUEUE_PREFIX', { infer: true });
    this.channel = `${prefix}:realtime:org-changed`;
    this.notificationChannel = `${prefix}:realtime:notification`;
  }

  /** Announce a change from any process. In the API it goes straight out; elsewhere via Redis. */
  async publish(event: OrgChangedEvent): Promise<void> {
    if (this.realtime.isLive) return this.realtime.publishOrgChange(event);
    if (!this.url) return;
    try {
      await (await this.connectedPublisher()).publish(this.channel, JSON.stringify(event));
    } catch {
      this.log.warn('Could not announce a background change (clients will see it on refresh)');
    }
  }

  /** The publisher, connected. (Without this wait, the very first note after start-up was lost.) */
  private async connectedPublisher(): Promise<IORedis> {
    const publisher = (this.publisher ??= new IORedis(this.url!, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    }));
    publisher.on('error', () => undefined);
    if (publisher.status !== 'ready') {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('redis not ready')), 2000);
        publisher.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return publisher;
  }

  /**
   * Tells one person a notification was created for them (ids only). Best effort: it NEVER
   * throws, so a Redis problem cannot undo a saved notification. The person still sees it the
   * next time the list or the unread count is read.
   */
  async publishNotification(recipientId: string, event: NotificationCreatedEvent): Promise<void> {
    try {
      if (this.realtime.isLive) return this.realtime.publishNotification(recipientId, event);
      if (!this.url) return;
      await (
        await this.connectedPublisher()
      ).publish(this.notificationChannel, JSON.stringify({ recipientId, ...event }));
    } catch {
      this.log.warn('Could not announce a notification (it will show on the next refresh)');
    }
  }

  /** The API process calls this once at start-up to forward the worker's notes to browsers. */
  async startListening(): Promise<void> {
    if (!this.url || this.subscriber) return;
    this.subscriber = new IORedis(this.url);
    this.subscriber.on('error', () => undefined); // reconnects by itself; a hint is never critical
    await this.subscriber.subscribe(this.channel, this.notificationChannel);
    this.subscriber.on('message', (channel, message) => {
      if (channel === this.notificationChannel) {
        const n = relayedNotification.safeParse(safeJson(message));
        if (n.success) {
          const { recipientId, ...event } = n.data; // the recipient decides the room, and is not sent on
          this.realtime.publishNotification(recipientId, event);
        }
        return;
      }
      const event = this.parse(message);
      if (event) this.realtime.publishOrgChange(event);
    });
  }

  private parse(message: string): OrgChangedEvent | null {
    try {
      const e = JSON.parse(message) as Partial<OrgChangedEvent>;
      if (typeof e.organizationId !== 'string') return null;
      return {
        organizationId: e.organizationId,
        projectId: typeof e.projectId === 'string' ? e.projectId : null,
        taskId: typeof e.taskId === 'string' ? e.taskId : null,
        actorId: typeof e.actorId === 'string' ? e.actorId : null,
      };
    } catch {
      return null;
    }
  }

  onApplicationShutdown(): void {
    this.publisher?.disconnect();
    this.subscriber?.disconnect();
    this.publisher = null;
    this.subscriber = null;
  }
}

@Global()
@Module({ providers: [OrgChangeRelay], exports: [OrgChangeRelay] })
export class OrgChangeRelayModule {}
