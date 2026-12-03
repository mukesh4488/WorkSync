import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  attachRepositorySchema,
  availableReposQuerySchema,
  Permission,
  type AttachRepositoryInput,
  type AvailableReposQuery,
  type AvailableRepositoryDto,
  type GitHubConnectionDto,
  type GitHubRepositoryDto,
} from '@worksync/shared';
import type { Request, Response } from 'express';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { CurrentUser, OrgContext, OrgCtx, type AuthUser } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { GitHubConfig } from './github-config.service';
import { GitHubService } from './github.service';

/** Reading the connection (names only, never secrets) is open to every member; changing it is not. */
@Controller('organizations/:orgId/github')
@UseGuards(MembershipGuard)
export class GitHubController {
  constructor(private readonly github: GitHubService) {}

  @Get()
  status(@OrgCtx() ctx: OrgContext): Promise<GitHubConnectionDto> {
    return this.github.status(ctx);
  }

  @RequirePermission(Permission.INTEGRATION_MANAGE)
  @HttpCode(200)
  @Post('connect')
  connect(@OrgCtx() ctx: OrgContext, @Req() req: Request): Promise<{ url: string }> {
    return this.github.startConnect(ctx, req.ip);
  }

  @RequirePermission(Permission.INTEGRATION_MANAGE)
  @HttpCode(204)
  @Delete()
  async disconnect(@OrgCtx() ctx: OrgContext, @Req() req: Request): Promise<void> {
    await this.github.disconnect(ctx, req.ip);
  }

  @RequirePermission(Permission.INTEGRATION_MANAGE)
  @Get('repositories/available')
  async available(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(availableReposQuerySchema)) query: AvailableReposQuery,
  ): Promise<{ repositories: AvailableRepositoryDto[] }> {
    return { repositories: await this.github.availableRepositories(ctx, query.page) };
  }

  @RequirePermission(Permission.INTEGRATION_MANAGE)
  @Post('repositories')
  async attach(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(attachRepositorySchema)) body: AttachRepositoryInput,
    @Req() req: Request,
  ): Promise<{ repository: GitHubRepositoryDto }> {
    return { repository: await this.github.attach(ctx, body, req.ip) };
  }

  @RequirePermission(Permission.INTEGRATION_MANAGE)
  @HttpCode(204)
  @Delete('repositories/:repositoryId')
  async detach(
    @OrgCtx() ctx: OrgContext,
    @Param('repositoryId', ParseUUIDPipe) repositoryId: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.github.detach(ctx, repositoryId, req.ip);
  }
}

/**
 * Where GitHub sends the browser back after the person approves. It is outside any organization
 * URL, so it works only for a logged-in person, and the "state" ties it to the right one.
 */
@Controller('github')
export class GitHubCallbackController {
  constructor(
    private readonly github: GitHubService,
    private readonly config: GitHubConfig,
  ) {}

  @Get('callback')
  async callback(
    @CurrentUser() user: AuthUser,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const text = (v: unknown) => (typeof v === 'string' && v.length <= 2048 ? v : undefined);
    const { outcome, orgSlug } = await this.github.completeConnect(
      user.id,
      { code: text(query.code), state: text(query.state), error: text(query.error) },
      req.ip,
    );
    const target = orgSlug
      ? `${this.config.webOrigin}/o/${encodeURIComponent(orgSlug)}/settings/integrations`
      : `${this.config.webOrigin}/dashboard`;
    // Only a fixed code goes in the address (never a message from GitHub).
    res.redirect(302, `${target}?github=${outcome}`);
  }
}
