import { Module } from '@nestjs/common';
import { RetentionConfig } from './retention.config';
import { RetentionService } from './retention.service';

/**
 * Data retention (ADR-041). S1: counting, reporting and the audit entry only. The module has no
 * route, no timer and no scheduler, and nothing in the application calls the service yet.
 */
@Module({
  providers: [RetentionConfig, RetentionService],
  exports: [RetentionService, RetentionConfig],
})
export class RetentionModule {}
