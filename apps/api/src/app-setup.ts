import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import type { Env } from './config/env';
import { WorksyncIoAdapter } from './realtime/io-adapter';

/** Most a webhook body may be (GitHub itself caps deliveries at 25 MB; ours are far smaller). */
export const WEBHOOK_BODY_LIMIT = '2mb';

/**
 * Webhook signatures are computed over the exact bytes GitHub sent, so these routes get the
 * body as a raw Buffer (before the normal JSON parser would change it) and a hard size limit.
 */
const rawWebhookBody = (): express.RequestHandler => {
  const parse = express.raw({ type: () => true, limit: WEBHOOK_BODY_LIMIT });
  return (req, res, next) =>
    parse(req, res, (err?: unknown) => {
      if (!err) return next();
      const status = (err as { status?: number }).status === 413 ? 413 : 400;
      res.status(status).json({
        statusCode: status,
        message: status === 413 ? 'Payload too large' : 'Invalid payload',
      });
    });
};

/**
 * Settings shared by the real server (main.ts) and the tests, so tests run
 * against the same security configuration as production.
 */
export function configureApp(app: INestApplication): void {
  const config = app.get<ConfigService<Env, true>>(ConfigService);

  // Behind a reverse proxy the real client address is in X-Forwarded-For; only trust it for the
  // number of proxies we run (TRUST_PROXY), otherwise anyone could forge it. Off by default.
  const trustProxy = config.get('TRUST_PROXY', { infer: true });
  if (trustProxy !== false) {
    (app.getHttpAdapter().getInstance() as express.Express).set('trust proxy', trustProxy);
  }

  app.setGlobalPrefix('api/v1');
  app.use(helmet()); // secure HTTP headers
  app.use('/api/v1/webhooks', rawWebhookBody());
  app.use(cookieParser());
  app.useWebSocketAdapter(new WorksyncIoAdapter(app, config.get('WEB_ORIGIN', { infer: true })));
  app.enableCors({
    origin: config.get('WEB_ORIGIN', { infer: true }), // only our own frontend
    credentials: true, // allow cookies
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'X-Requested-With', 'X-Refresh-Recovery-Key'],
  });
}
