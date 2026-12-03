import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { configureApp } from './app-setup';
import type { Env } from './config/env';
import { OrgChangeRelay } from './realtime/org-change-relay';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  configureApp(app);
  app.enableShutdownHooks(); // close the database cleanly on Ctrl+C / deploy

  const port = app.get<ConfigService<Env, true>>(ConfigService).get('API_PORT', { infer: true });
  await app.listen(port);
  await app.get(OrgChangeRelay).startListening(); // forwards background changes to browsers
  app.get(Logger).log(`WorkSync API listening on http://localhost:${port}/api/v1`);
}

void bootstrap();
