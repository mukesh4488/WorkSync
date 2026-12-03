import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { TokenCrypto } from './token-crypto';

/** The scopes asked from GitHub: read the account's repositories and manage their webhooks. */
export const GITHUB_SCOPES = 'repo write:repo_hook';

/** Everything about "is GitHub set up on this server, and where do we talk to it". */
@Injectable()
export class GitHubConfig {
  readonly configured: boolean;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly apiUrl: string;
  readonly oauthUrl: string;
  readonly publicUrl: string;
  readonly webOrigin: string;
  private readonly crypto: TokenCrypto | null;

  constructor(config: ConfigService<Env, true>) {
    const get = <K extends keyof Env>(key: K) => config.get(key, { infer: true }) as Env[K];
    this.clientId = get('GITHUB_CLIENT_ID') ?? '';
    this.clientSecret = get('GITHUB_CLIENT_SECRET') ?? '';
    this.apiUrl = get('GITHUB_API_URL').replace(/\/+$/, '');
    this.oauthUrl = get('GITHUB_OAUTH_URL').replace(/\/+$/, '');
    this.publicUrl = (get('API_PUBLIC_URL') ?? '').replace(/\/+$/, '');
    this.webOrigin = new URL(get('WEB_ORIGIN')).origin;
    const key = get('GITHUB_TOKEN_ENCRYPTION_KEY');
    this.configured = Boolean(this.clientId && this.clientSecret && key && this.publicUrl);
    this.crypto = this.configured && key ? new TokenCrypto(key) : null;
  }

  /** Throws a clear 503 instead of failing in the middle of something. */
  require(): TokenCrypto {
    if (!this.crypto) {
      throw new ServiceUnavailableException('GitHub integration is not configured on this server');
    }
    return this.crypto;
  }

  get callbackUrl(): string {
    return `${this.publicUrl}/api/v1/github/callback`;
  }

  webhookUrl(repositoryId: string): string {
    return `${this.publicUrl}/api/v1/webhooks/github/${repositoryId}`;
  }

  tokenContext(organizationId: string): string {
    return `github-token:${organizationId}`;
  }

  webhookContext(organizationId: string, repositoryId: string): string {
    return `github-webhook:${organizationId}:${repositoryId}`;
  }
}
