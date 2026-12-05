import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AiRequestKind } from '@worksync/database';
import type {
  AiRisksDto,
  AiRisksRequest,
  AiStatusDto,
  AiSummaryDto,
  AiSummaryRequest,
  AiUnavailableReason,
} from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { AiConfig } from './ai-config';
import { AiFactsService } from './ai-facts.service';
import { AI_PROVIDER, AiProviderError, type AiProvider } from './ai-provider';
import {
  cleanOutput,
  isGrounded,
  packFacts,
  risksPrompt,
  summaryPrompt,
  type Prompt,
} from './ai-prompts';
import { computeRisks, overallLevel } from './ai-risk';

const KIND: Record<AiSummaryRequest['kind'], AiRequestKind> = {
  project: 'SUMMARY_PROJECT',
  sprint: 'SUMMARY_SPRINT',
  task: 'SUMMARY_TASK',
};
const TEN_MINUTES = 10 * 60_000;
const HOUR = 60 * 60_000;

type Outcome =
  | { ok: true; text: string; inputTokens: number | null; outputTokens: number | null }
  | { ok: false; reason: AiUnavailableReason };

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly facts: AiFactsService,
    private readonly config: AiConfig,
    @Inject(AI_PROVIDER) private readonly provider: AiProvider | null,
  ) {}

  status(): AiStatusDto {
    return {
      configured: this.provider !== null,
      provider: this.provider?.name ?? null,
      limits: {
        userRequestsPer10Minutes: this.config.userRequestsPer10Minutes,
        maxOutputCharacters: this.config.maxOutputCharacters,
      },
    };
  }

  // ------------------------------------------------------------------------- summaries

  async summary(ctx: OrgContext, request: AiSummaryRequest): Promise<AiSummaryDto> {
    this.requireProvider();
    // Reading the facts also proves the record is in the caller's organization (404 otherwise);
    // that happens before anything is counted against the rate limit or sent anywhere.
    const data =
      request.kind === 'project'
        ? await this.facts.project(ctx.organizationId, request.id)
        : request.kind === 'sprint'
          ? await this.facts.sprint(ctx.organizationId, request.id)
          : await this.facts.task(ctx.organizationId, request.id);
    const prompt = summaryPrompt(request.kind, packFacts(data));
    const outcome = await this.run(ctx, KIND[request.kind], request.id, prompt);
    if (!outcome.ok) throw this.failure(outcome.reason);
    return {
      kind: request.kind,
      targetId: request.id,
      text: outcome.text,
      generatedAt: new Date().toISOString(),
      usage: { inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens },
    };
  }

  // ---------------------------------------------------------------------------- risks

  /**
   * The indicators are measured and returned whatever happens to the model. The model only gets
   * to explain them; if it is off, slow, broken, or uses a number that is not in the indicators,
   * the indicators still stand and the explanation says why it is missing.
   */
  async risks(ctx: OrgContext, request: AiRisksRequest): Promise<AiRisksDto> {
    const { input, project } = await this.facts.riskInput(ctx.organizationId, request.projectId);
    const indicators = computeRisks(input);
    const level = overallLevel(indicators);
    const dto = (explanation: AiRisksDto['explanation']): AiRisksDto => ({
      projectId: request.projectId,
      generatedAt: new Date().toISOString(),
      level,
      indicators,
      explanation,
    });
    if (!this.provider) {
      return dto({ available: false, text: null, reason: 'not_configured' });
    }
    const count = (s: string) => indicators.filter((i) => i.severity === s).length;
    const factsJson = packFacts({
      project: project.key,
      level,
      indicatorCount: indicators.length,
      high: count('HIGH'),
      medium: count('MEDIUM'),
      low: count('LOW'),
      indicators: indicators.map((i) => ({
        id: i.id,
        severity: i.severity,
        title: i.title,
        detail: i.detail,
        metrics: i.metrics,
        examples: i.taskKeys,
      })),
    });
    const outcome = await this.run(
      ctx,
      'RISK_EXPLANATION',
      request.projectId,
      risksPrompt(factsJson),
      (text) => isGrounded(text, factsJson),
    );
    return dto(
      outcome.ok
        ? { available: true, text: outcome.text, reason: null }
        : { available: false, text: null, reason: outcome.reason },
    );
  }

  // ----------------------------------------------------------------------------- core

  private requireProvider(): AiProvider {
    if (!this.provider) {
      throw new ServiceUnavailableException('AI is not configured on this server');
    }
    return this.provider;
  }

  /**
   * One model call, start to finish: reserve a slot (this is the rate limit and the audit row at
   * once), call the provider with a time limit, check the answer, and close the audit row. The
   * audit row gets numbers and a fixed code, never the prompt, the answer or an error message.
   */
  private async run(
    ctx: OrgContext,
    kind: AiRequestKind,
    targetId: string,
    prompt: Prompt,
    accept: (text: string) => boolean = () => true,
  ): Promise<Outcome> {
    const provider = this.requireProvider();
    const rowId = await this.reserve(ctx, kind, targetId, provider);
    const started = Date.now();
    const close = (
      status: 'SUCCEEDED' | 'FAILED' | 'TIMED_OUT' | 'REJECTED',
      extra: { errorCode?: string; inputTokens?: number | null; outputTokens?: number | null } = {},
    ) =>
      this.prisma.aiRequest
        .update({
          where: { id: rowId },
          data: { status, completedAt: new Date(), durationMs: Date.now() - started, ...extra },
        })
        .catch((error: unknown) =>
          // Never lets an audit failure break the request, never silent either.
          this.logger.error(`Could not close AI request ${rowId}: ${(error as Error).name}`),
        );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      // The race makes the time limit real even for a provider that ignores the signal.
      const completion = await Promise.race([
        provider.complete({
          system: prompt.system,
          user: prompt.user,
          maxOutputTokens: this.config.maxOutputTokens,
          signal: controller.signal,
        }),
        new Promise<never>((_, reject) =>
          controller.signal.addEventListener('abort', () => reject(new AiProviderError('timeout'))),
        ),
      ]);
      const text = cleanOutput(completion.text, this.config.maxOutputCharacters);
      const tokens = { inputTokens: completion.inputTokens, outputTokens: completion.outputTokens };
      if (!text) {
        await close('FAILED', { errorCode: 'bad_response', ...tokens });
        return { ok: false, reason: 'provider_error' };
      }
      if (!accept(text)) {
        await close('REJECTED', { errorCode: 'ungrounded_output', ...tokens });
        this.logger.warn(`AI answer withheld (${kind}): it used numbers that are not in the data`);
        return { ok: false, reason: 'withheld' };
      }
      await close('SUCCEEDED', tokens);
      return { ok: true, text, ...tokens };
    } catch (error) {
      const code = error instanceof AiProviderError ? error.code : 'provider_unavailable';
      // Only the fixed code is logged or stored. The error object itself may carry content.
      this.logger.warn(`AI request failed (${kind}): ${code}`);
      await close(code === 'timeout' ? 'TIMED_OUT' : 'FAILED', { errorCode: code });
      return {
        ok: false,
        reason:
          code === 'timeout'
            ? 'timeout'
            : code === 'provider_rate_limited'
              ? 'rate_limited_by_provider'
              : 'provider_error',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Counts recent requests under a per-person lock, so two parallel requests cannot both slip in. */
  private async reserve(
    ctx: OrgContext,
    kind: AiRequestKind,
    targetId: string,
    provider: AiProvider,
  ): Promise<string> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ai:${ctx.userId}`}))`;
      const now = Date.now();
      const [mine, org] = await Promise.all([
        tx.aiRequest.count({
          where: {
            organizationId: ctx.organizationId,
            userId: ctx.userId,
            createdAt: { gte: new Date(now - TEN_MINUTES) },
          },
        }),
        tx.aiRequest.count({
          where: {
            organizationId: ctx.organizationId,
            createdAt: { gte: new Date(now - HOUR) },
          },
        }),
      ]);
      if (mine >= this.config.userRequestsPer10Minutes) {
        throw new HttpException(
          'You have used all your AI requests for now. Try again in a few minutes.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      if (org >= this.config.orgRequestsPerHour) {
        throw new HttpException(
          'Your organization has used all its AI requests for this hour.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      const row = await tx.aiRequest.create({
        data: {
          organizationId: ctx.organizationId,
          userId: ctx.userId,
          kind,
          targetId,
          provider: provider.name,
          model: provider.model.slice(0, 100),
        },
        select: { id: true },
      });
      return row.id;
    });
  }

  private failure(reason: AiUnavailableReason): HttpException {
    switch (reason) {
      case 'timeout':
        return new GatewayTimeoutException('The AI service took too long to answer');
      case 'rate_limited_by_provider':
        return new ServiceUnavailableException('The AI service is busy; try again in a moment');
      case 'withheld':
        return new BadGatewayException('The AI answer could not be used');
      default:
        return new BadGatewayException('The AI service could not answer right now');
    }
  }
}
