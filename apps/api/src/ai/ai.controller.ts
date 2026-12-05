import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  aiRisksRequestSchema,
  aiSummaryRequestSchema,
  Permission,
  type AiRisksDto,
  type AiRisksRequest,
  type AiStatusDto,
  type AiSummaryDto,
  type AiSummaryRequest,
} from '@worksync/shared';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { AiService } from './ai.service';

/**
 * Same audience as the data itself: whoever may read content may ask for a summary of it. The
 * per-person limits are in the service; the throttle here only stops bursts from one address.
 */
@Controller('organizations/:orgId/ai')
@UseGuards(MembershipGuard)
export class AiController {
  constructor(private readonly ai: AiService) {}

  @RequirePermission(Permission.CONTENT_READ)
  @Get('status')
  status(): AiStatusDto {
    return this.ai.status();
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('summaries')
  summary(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(aiSummaryRequestSchema)) body: AiSummaryRequest,
  ): Promise<AiSummaryDto> {
    return this.ai.summary(ctx, body);
  }

  @RequirePermission(Permission.CONTENT_READ)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('risks')
  risks(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(aiRisksRequestSchema)) body: AiRisksRequest,
  ): Promise<AiRisksDto> {
    return this.ai.risks(ctx, body);
  }
}
