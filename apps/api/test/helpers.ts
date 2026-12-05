import type { INestApplication, Type } from '@nestjs/common';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app-setup';
import { PrismaService } from '../src/prisma/prisma.service';

export const STRONG_PASSWORD = 'Str0ngPassword!';

export async function createTestApp(
  extraControllers: Type<unknown>[] = [],
  /** Lets a test replace providers (for example the AI provider) before the app starts. */
  configure: (builder: TestingModuleBuilder) => TestingModuleBuilder = (b) => b,
): Promise<INestApplication> {
  const moduleRef = await configure(
    Test.createTestingModule({
      imports: [AppModule],
      controllers: extraControllers,
    }),
  ).compile();
  const app = moduleRef.createNestApplication();
  configureApp(app); // identical security setup to production
  await app.init();
  return app;
}

/** Deletes all data between tests so each test starts clean. */
export async function resetDatabase(app: INestApplication): Promise<void> {
  const prisma = app.get(PrismaService);
  await prisma.$executeRawUnsafe('TRUNCATE TABLE users, organizations, audit_logs CASCADE');
}

/**
 * A fake browser: it remembers cookies between calls (like a real one) and
 * always sends the CSRF header our frontend will send.
 */
export function browser(app: INestApplication) {
  return request.agent(app.getHttpServer()).set('X-Requested-With', 'worksync');
}

export type Browser = ReturnType<typeof browser>;

export async function registerUser(
  b: Browser,
  email: string,
  name = 'Test User',
  password = STRONG_PASSWORD,
) {
  const res = await b.post('/api/v1/auth/register').send({ name, email, password });
  if (res.status !== 201)
    throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.user as { id: string; email: string; name: string };
}

export function setCookies(res: request.Response): string[] {
  const header = res.headers['set-cookie'] as unknown as string[] | string | undefined;
  return header === undefined ? [] : Array.isArray(header) ? header : [header];
}
