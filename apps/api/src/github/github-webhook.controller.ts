import { Controller, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Public } from '../common/public.decorator';
import { SkipCsrf } from '../common/skip-csrf.decorator';
import { GitHubWebhookService } from './github-webhook.service';

/**
 * Called by GitHub's servers, not by a person: no login, no CSRF header. The signature check in
 * the service is what proves the caller. Throttled per address, with room for GitHub's retries.
 */
@Controller('webhooks/github')
export class GitHubWebhookController {
  constructor(private readonly webhooks: GitHubWebhookService) {}

  @Public()
  @SkipCsrf()
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  @HttpCode(202)
  @Post(':repositoryId')
  async receive(
    @Param('repositoryId') repositoryId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ outcome: string }> {
    const result = await this.webhooks.receive(repositoryId, req.headers, req.body);
    res.status(result.status);
    return { outcome: result.outcome };
  }
}
