import { Logger } from '@nestjs/common';
import { QueueConnection } from './queue-connection';
import type { QueueConfig } from './queue.config';

describe('QueueConnection Redis errors', () => {
  it('logs one structured warning for a stream of connection errors, and keeps retrying', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const connection = new QueueConnection({
      redisUrl: 'redis://127.0.0.1:1',
      queueName: 'q',
      prefix: 'p',
    } as unknown as QueueConfig);
    const client = connection.newConnection();
    try {
      // several refused attempts happen quickly; only the first is logged inside the 30 s window
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.length).toBe(1);
      expect(messages[0]).toMatch(/^Redis connection error: .*ECONNREFUSED/);
    } finally {
      client.disconnect();
      warn.mockRestore();
    }
  });

  it('answers false from ping() when Redis is not reachable', async () => {
    const connection = new QueueConnection({
      redisUrl: 'redis://127.0.0.1:1',
      queueName: 'q',
      prefix: 'p',
    } as unknown as QueueConfig);
    expect(await connection.ping(500)).toBe(false);
    await connection.onApplicationShutdown();
  });
});
