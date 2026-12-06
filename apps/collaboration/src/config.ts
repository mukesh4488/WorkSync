import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  WEB_ORIGIN: z.url().default('http://localhost:5173'),
  COLLABORATION_PORT: z.coerce.number().int().min(1).max(65535).default(4001),
  COLLABORATION_ADDRESS: z.string().default('127.0.0.1'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
});
export type CollabConfig = z.infer<typeof schema>;

/** Reads and checks the settings (same .env file as the API). Stops the server early with a clear message. */
export function loadConfig(env: Record<string, string | undefined> = process.env): CollabConfig {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('\n  ');
    throw new Error(`Invalid collaboration server settings:\n  ${problems}`);
  }
  return result.data;
}
