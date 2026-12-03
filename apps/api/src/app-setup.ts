import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type { Env } from './config/env';
import { WorksyncIoAdapter } from './realtime/io-adapter';

/**
 * Settings shared by the real server (main.ts) and the tests, so tests run
 * against the same security configuration as production.
 */
export function configureApp(app: INestApplication): void {
  const config = app.get<ConfigService<Env, true>>(ConfigService);

  app.setGlobalPrefix('api/v1');
  app.use(helmet()); // secure HTTP headers
  app.use(cookieParser());
  app.useWebSocketAdapter(new WorksyncIoAdapter(app, config.get('WEB_ORIGIN', { infer: true })));
  app.enableCors({
    origin: config.get('WEB_ORIGIN', { infer: true }), // only our own frontend
    credentials: true, // allow cookies
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'X-Requested-With'],
  });
}
