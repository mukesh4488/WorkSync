import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@worksync/database';
import {
  roleHasPermission,
  Permission,
  type AvailableRepositoryDto,
  type GitHubConnectionDto,
  type GitHubRepositoryDto,
} from '@worksync/shared';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AuditService } from '../common/audit/audit.service';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { GitHubClient } from './github-client';
import { GitHubConfig } from './github-config.service';

const STATE_TTL_MS = 10 * 60 * 1000;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/** Why the OAuth round trip ended. Only these fixed codes ever reach the browser's address. */
export type ConnectOutcome = 'connected' | 'denied' | 'invalid' | 'failed' | 'other_account';

const toRepoDto = (r: Prisma.GitHubRepositoryGetPayload<object>): GitHubRepositoryDto => ({
  id: r.id,
  workspaceId: r.workspaceId,
  githubRepoId: r.githubRepoId,
  fullName: r.fullName,
  defaultBranch: r.defaultBranch,
  isActive: r.isActive,
  createdAt: r.createdAt.toISOString(),
});

/**
 * Connecting an organization to GitHub and choosing repositories (ADR-030). Every query includes
 * the caller's organization. The access token is decrypted only inside this class, only to call
 * GitHub, and is never returned, logged or put in an error message.
 */
@Injectable()
export class GitHubService {
  private readonly log = new Logger(GitHubService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: GitHubConfig,
    private readonly github: GitHubClient,
  ) {}

  // ------------------------------------------------------------------ status

  async status(ctx: OrgContext): Promise<GitHubConnectionDto> {
    const integration = await this.prisma.gitHubIntegration.findUnique({
      where: { organizationId: ctx.organizationId },
      include: { repositories: { orderBy: { fullName: 'asc' } } },
    });
    return {
      configured: this.config.configured,
      connected: Boolean(integration),
      login: integration?.githubLogin ?? null,
      connectedAt: integration?.createdAt.toISOString() ?? null,
      repositories: integration?.repositories.map(toRepoDto) ?? [],
    };
  }

  private async integrationOrThrow(organizationId: string) {
    const integration = await this.prisma.gitHubIntegration.findUnique({
      where: { organizationId },
    });
    if (!integration) throw new ConflictException('GitHub is not connected for this organization');
    return integration;
  }

  private tokenOf(integration: { organizationId: string; accessTokenEnc: string }): string {
    return this.config
      .require()
      .decrypt(integration.accessTokenEnc, this.config.tokenContext(integration.organizationId));
  }

  // ----------------------------------------------------------------- connect

  /** Step 1: a single-use "state" is saved and the address to send the browser to is returned. */
  async startConnect(ctx: OrgContext, ip?: string): Promise<{ url: string }> {
    this.config.require();
    // Tidy up old values now and then, and allow one open attempt per person and organization.
    await this.prisma.gitHubOAuthState.deleteMany({
      where: {
        OR: [
          { expiresAt: { lt: new Date() } },
          { organizationId: ctx.organizationId, userId: ctx.userId },
        ],
      },
    });
    const state = randomBytes(32).toString('hex');
    await this.prisma.gitHubOAuthState.create({
      data: {
        stateHash: hash(state),
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        expiresAt: new Date(Date.now() + STATE_TTL_MS),
      },
    });
    await this.audit.record({
      action: 'github.connect_started',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      ip,
    });
    return { url: this.github.authorizeUrl(state) };
  }

  /**
   * Step 2: GitHub sent the browser back with a code. Everything is checked before the code is
   * used: the state exists, is unused and fresh, belongs to THIS logged-in person, and that
   * person may still manage integrations. The state is burned first, so it works only once.
   */
  async completeConnect(
    userId: string,
    params: { code?: string; state?: string; error?: string },
    ip?: string,
  ): Promise<{ outcome: ConnectOutcome; orgSlug: string | null }> {
    if (!this.config.configured || !params.state || !/^[a-f0-9]{64}$/.test(params.state)) {
      return { outcome: 'invalid', orgSlug: null };
    }
    const row = await this.prisma.gitHubOAuthState.findUnique({
      where: { stateHash: hash(params.state) },
      include: { organization: { select: { slug: true } } },
    });
    if (!row || row.userId !== userId || row.usedAt || row.expiresAt < new Date()) {
      return { outcome: 'invalid', orgSlug: null };
    }
    const burned = await this.prisma.gitHubOAuthState.updateMany({
      where: { id: row.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (burned.count !== 1) return { outcome: 'invalid', orgSlug: null };
    const orgSlug = row.organization.slug;

    const member = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: row.organizationId, userId } },
      select: { role: true },
    });
    if (!member || !roleHasPermission(member.role, Permission.INTEGRATION_MANAGE)) {
      return { outcome: 'invalid', orgSlug: null };
    }
    if (params.error || !params.code) return { outcome: 'denied', orgSlug };

    try {
      const token = await this.github.exchangeCode(params.code);
      if (!token) return { outcome: 'failed', orgSlug };
      const user = await this.github.getUser(token);
      const existing = await this.prisma.gitHubIntegration.findUnique({
        where: { organizationId: row.organizationId },
        include: { _count: { select: { repositories: true } } },
      });
      // Webhooks were installed with the old account's token; switching accounts silently would
      // leave them behind. Make the person disconnect first.
      if (existing && existing.githubUserId !== user.id && existing._count.repositories > 0) {
        return { outcome: 'other_account', orgSlug };
      }
      const data = {
        connectedById: userId,
        githubUserId: user.id,
        githubLogin: user.login,
        accessTokenEnc: this.config
          .require()
          .encrypt(token, this.config.tokenContext(row.organizationId)),
        scopes: '',
      };
      await this.prisma.gitHubIntegration.upsert({
        where: { organizationId: row.organizationId },
        create: { organizationId: row.organizationId, ...data },
        update: data,
      });
      await this.audit.record({
        action: 'github.connected',
        actorId: userId,
        organizationId: row.organizationId,
        ip,
        metadata: { login: user.login },
      });
      return { outcome: 'connected', orgSlug };
    } catch (error) {
      // Log the kind of failure, never the response (it could echo the code or token).
      this.log.warn(
        `GitHub connection failed: ${error instanceof Error ? error.constructor.name : 'unknown'}`,
      );
      return { outcome: 'failed', orgSlug };
    }
  }

  async disconnect(ctx: OrgContext, ip?: string): Promise<void> {
    const integration = await this.prisma.gitHubIntegration.findUnique({
      where: { organizationId: ctx.organizationId },
      include: { repositories: true },
    });
    if (!integration) throw new NotFoundException('GitHub is not connected');
    // Clean up on GitHub first (best effort), then forget everything here in one step.
    if (this.config.configured) {
      const token = this.tokenOf(integration);
      for (const repo of integration.repositories) {
        if (repo.webhookId) await this.github.deleteWebhook(token, repo.fullName, repo.webhookId);
      }
      await this.github.revokeGrant(token);
    }
    await this.prisma.gitHubIntegration.deleteMany({
      where: { organizationId: ctx.organizationId },
    });
    await this.audit.record({
      action: 'github.disconnected',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      ip,
      metadata: { repositories: integration.repositories.length },
    });
  }

  // ------------------------------------------------------------ repositories

  async availableRepositories(ctx: OrgContext, page: number): Promise<AvailableRepositoryDto[]> {
    const integration = await this.integrationOrThrow(ctx.organizationId);
    const [repos, attached] = await Promise.all([
      this.github.listRepositories(this.tokenOf(integration), page),
      this.prisma.gitHubRepository.findMany({
        where: { organizationId: ctx.organizationId },
        select: { id: true, githubRepoId: true },
      }),
    ]);
    const byGithubId = new Map(attached.map((a) => [a.githubRepoId, a.id]));
    return repos
      .filter((r) => r.admin) // only repositories where a webhook can be installed
      .map((r) => ({
        githubRepoId: r.id,
        fullName: r.fullName,
        private: r.private,
        defaultBranch: r.defaultBranch,
        attachedRepositoryId: byGithubId.get(r.id) ?? null,
      }));
  }

  async attach(
    ctx: OrgContext,
    input: { workspaceId: string; githubRepoId: string },
    ip?: string,
  ): Promise<GitHubRepositoryDto> {
    const integration = await this.integrationOrThrow(ctx.organizationId);
    const workspace = await this.prisma.workspace.findFirst({
      where: { id: input.workspaceId, organizationId: ctx.organizationId },
      select: { id: true },
    });
    if (!workspace) throw new BadRequestException('Workspace not found');
    if (
      await this.prisma.gitHubRepository.findUnique({
        where: {
          organizationId_githubRepoId: {
            organizationId: ctx.organizationId,
            githubRepoId: input.githubRepoId,
          },
        },
        select: { id: true },
      })
    ) {
      throw new ConflictException('This repository is already attached in this organization');
    }

    const token = this.tokenOf(integration);
    // Ask GitHub about the repository ourselves: never trust a name sent by the browser.
    const remote = await this.github.getRepository(token, input.githubRepoId);
    if (!remote)
      throw new NotFoundException(
        'Repository not found on GitHub, or the connected account cannot see it',
      );
    if (!remote.admin) {
      throw new BadRequestException(
        'You need admin access to this repository on GitHub to add a webhook',
      );
    }

    const crypto = this.config.require();
    const id = randomUUID();
    const secret = randomBytes(32).toString('hex');
    try {
      await this.prisma.gitHubRepository.create({
        data: {
          id,
          organizationId: ctx.organizationId,
          integrationId: integration.id,
          workspaceId: workspace.id,
          githubRepoId: remote.id,
          fullName: remote.fullName,
          defaultBranch: remote.defaultBranch,
          isActive: false, // switched on once the webhook exists
          webhookSecretEnc: crypto.encrypt(
            secret,
            this.config.webhookContext(ctx.organizationId, id),
          ),
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('This repository is already attached in this organization');
      }
      throw error;
    }
    let hookId: string;
    try {
      hookId = await this.github.createWebhook(
        token,
        remote.fullName,
        this.config.webhookUrl(id),
        secret,
      );
    } catch (error) {
      await this.prisma.gitHubRepository.deleteMany({ where: { id } });
      throw error;
    }
    const saved = await this.prisma.gitHubRepository
      .update({ where: { id }, data: { webhookId: hookId, isActive: true } })
      .catch(async (error: unknown) => {
        await this.github.deleteWebhook(token, remote.fullName, hookId);
        await this.prisma.gitHubRepository.deleteMany({ where: { id } });
        throw error;
      });
    await this.audit.record({
      action: 'github.repository_attached',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'github_repository',
      targetId: id,
      ip,
      metadata: { fullName: remote.fullName, workspaceId: workspace.id },
    });
    return toRepoDto(saved);
  }

  async detach(ctx: OrgContext, repositoryId: string, ip?: string): Promise<void> {
    const repo = await this.prisma.gitHubRepository.findFirst({
      where: { id: repositoryId, organizationId: ctx.organizationId },
      include: { integration: true },
    });
    if (!repo) throw new NotFoundException('Repository not found');
    if (repo.webhookId && this.config.configured) {
      await this.github.deleteWebhook(
        this.tokenOf(repo.integration),
        repo.fullName,
        repo.webhookId,
      );
    }
    await this.prisma.gitHubRepository.deleteMany({
      where: { id: repo.id, organizationId: ctx.organizationId },
    });
    await this.audit.record({
      action: 'github.repository_detached',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'github_repository',
      targetId: repo.id,
      ip,
      metadata: { fullName: repo.fullName },
    });
  }
}
