import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import type { RetentionSettings } from './retention-policy';

/**
 * The retention settings, read once from the validated environment (ADR-041). Plain fields, so a
 * test can narrow them. `deleteEnabled` is the operator's switch for deletion (ADR-041, decision 5):
 * false unless RETENTION_DELETE_ENABLED is exactly `true`. `databaseUrl` is the connection the maintenance
 * lock opens for itself (ADR-041, decision 11(a)); it is the same DATABASE_URL the application uses.
 */
@Injectable()
export class RetentionConfig implements RetentionSettings {
  outboxCompletedDays: number;
  refreshTokenGraceDays: number;
  batchSize: number;
  maxRowsPerRun: number;
  deleteEnabled: boolean;
  databaseUrl: string;

  constructor(config: ConfigService<Env, true>) {
    this.outboxCompletedDays = config.get('RETENTION_OUTBOX_COMPLETED_DAYS', { infer: true });
    this.refreshTokenGraceDays = config.get('RETENTION_REFRESH_GRACE_DAYS', { infer: true });
    this.batchSize = config.get('RETENTION_BATCH_SIZE', { infer: true });
    this.maxRowsPerRun = config.get('RETENTION_MAX_ROWS_PER_RUN', { infer: true });
    this.deleteEnabled = config.get('RETENTION_DELETE_ENABLED', { infer: true }) === 'true';
    this.databaseUrl = config.get('DATABASE_URL', { infer: true });
  }
}
