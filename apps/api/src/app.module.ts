import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { randomUUID } from 'node:crypto';
import { LoggerModule } from 'nestjs-pino';
import path from 'node:path';
import { ChatModule } from './chat/chat.module';
import { AiModule } from './ai/ai.module';
import { AuthModule } from './auth/auth.module';
import { AllExceptionsFilter } from './common/all-exceptions.filter';
import { AuditModule } from './common/audit/audit.service';
import { CsrfGuard } from './common/csrf.guard';
import { DocumentsModule } from './documents/documents.module';
import { GitHubModule } from './github/github.module';
import { SprintsModule } from './sprints/sprints.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { Env, validateEnv } from './config/env';
import { HealthController } from './health/health.controller';
import { OrganizationsModule } from './organizations/organizations.module';
import { PrismaModule } from './prisma/prisma.module';
import { OrgChangeRelayModule } from './realtime/org-change-relay';
import { RealtimeCoreModule } from './realtime/realtime.service';
import { RealtimeModule } from './realtime/realtime.module';
import { RetentionModule } from './retention/retention.module';
import { ProjectsModule } from './projects/projects.module';
import { StorageModule } from './storage/storage.module';
import { TasksModule } from './tasks/tasks.module';
import { UsersModule } from './users/users.module';
import { WorkflowsModule } from './workflows/workflows.module';
import { NotificationsModule } from './notifications/notifications.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      // Root .env (works from both src/ and dist/). Real environment variables win over the file.
      envFilePath: path.resolve(__dirname, '../../../.env'),
      validate: validateEnv,
    }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        pinoHttp: {
          level: config.get('LOG_LEVEL', { infer: true }),
          // Every log line says which process wrote it (api, or worker: worker.ts sets this).
          base: { service: process.env.WORKSYNC_SERVICE ?? 'api', pid: process.pid },
          // Every request gets an id (also returned in error responses) to trace problems.
          genReqId: (req, res) => {
            const incoming = req.headers['x-request-id'];
            const id =
              typeof incoming === 'string' && incoming.length <= 100 ? incoming : randomUUID();
            res.setHeader('x-request-id', id);
            return id;
          },
          // Never write credentials into logs.
          redact: [
            'req.headers.cookie',
            'req.headers.authorization',
            'req.headers["x-refresh-recovery-key"]',
            'res.headers["set-cookie"]',
          ],
          transport:
            config.get('NODE_ENV', { infer: true }) === 'development'
              ? { target: 'pino-pretty', options: { singleLine: true } }
              : undefined,
        },
      }),
    }),
    // Global rate limit: 100 requests/minute/IP. Auth routes set stricter limits themselves.
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: 100 }],
      // Test-only switch so ordinary tests are not rate limited. Ignored outside NODE_ENV=test.
      skipIf: () => process.env.NODE_ENV === 'test' && process.env.THROTTLE_DISABLED === 'true',
    }),
    PrismaModule,
    AuditModule,
    RealtimeCoreModule,
    OrgChangeRelayModule,
    AuthModule,
    UsersModule,
    OrganizationsModule,
    StorageModule,
    ProjectsModule,
    TasksModule,
    DocumentsModule,
    ChatModule,
    SprintsModule,
    AnalyticsModule,
    AiModule,
    GitHubModule,
    WorkflowsModule,
    NotificationsModule,
    RetentionModule,
    RealtimeModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
  ],
})
export class AppModule {}
