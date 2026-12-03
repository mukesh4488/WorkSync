import { BadGatewayException, Injectable, UnauthorizedException } from '@nestjs/common';
import { GITHUB_SCOPES, GitHubConfig } from './github-config.service';

export interface GitHubUser {
  id: string;
  login: string;
}
export interface GitHubRepo {
  id: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  /** The connected account may administer it (needed to install a webhook). */
  admin: boolean;
}

/** GitHub refused the stored credentials: the person has to connect again. */
export class GitHubAuthError extends UnauthorizedException {
  constructor() {
    super('GitHub rejected the saved connection. Disconnect and connect GitHub again.');
  }
}

const FULL_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const TIMEOUT_MS = 10_000;

/**
 * The only code that talks to GitHub. Base addresses come from settings, so tests point it at a
 * local fake. Rules: a time limit on every call; owner/repo names are checked before they go into
 * an address; tokens only ever travel in the Authorization header; error messages are fixed text
 * (GitHub's answers are never copied into them).
 */
@Injectable()
export class GitHubClient {
  constructor(private readonly config: GitHubConfig) {}

  authorizeUrl(state: string): string {
    const url = new URL(`${this.config.oauthUrl}/login/oauth/authorize`);
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('redirect_uri', this.config.callbackUrl);
    url.searchParams.set('scope', GITHUB_SCOPES);
    url.searchParams.set('state', state);
    url.searchParams.set('allow_signup', 'false');
    return url.toString();
  }

  private async call(
    base: string,
    path: string,
    init: { method?: string; token?: string; body?: unknown; basic?: boolean } = {},
  ): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'WorkSync',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    if (init.basic) {
      headers.Authorization = `Basic ${Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString('base64')}`;
    }
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method: init.method ?? 'GET',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error', // never follow a redirect with the token attached
      });
    } catch {
      throw new BadGatewayException('Could not reach GitHub');
    }
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      /* empty or non-JSON answer */
    }
    return { status: res.status, json };
  }

  private api(path: string, init?: Parameters<GitHubClient['call']>[2]) {
    return this.call(this.config.apiUrl, path, init);
  }

  private check(status: number, ok: number[] = [200]): void {
    if (status === 401) throw new GitHubAuthError();
    if (!ok.includes(status)) throw new BadGatewayException('GitHub did not accept the request');
  }

  /** Exchanges the one-time code for an access token. Returns null if GitHub refuses the code. */
  async exchangeCode(code: string): Promise<string | null> {
    const { status, json } = await this.call(this.config.oauthUrl, '/login/oauth/access_token', {
      method: 'POST',
      body: {
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        code,
        redirect_uri: this.config.callbackUrl,
      },
    });
    const token = (json as { access_token?: unknown } | null)?.access_token;
    return status === 200 && typeof token === 'string' && token.length > 0 ? token : null;
  }

  async getUser(token: string): Promise<GitHubUser> {
    const { status, json } = await this.api('/user', { token });
    this.check(status);
    const u = json as { id?: number | string; login?: string };
    if (u?.id === undefined || typeof u.login !== 'string') {
      throw new BadGatewayException('GitHub sent an unexpected answer');
    }
    return { id: String(u.id), login: u.login };
  }

  private toRepo(raw: unknown): GitHubRepo | null {
    const r = raw as {
      id?: number | string;
      full_name?: string;
      private?: boolean;
      default_branch?: string;
      permissions?: { admin?: boolean };
    };
    if (r?.id === undefined || typeof r.full_name !== 'string' || !FULL_NAME.test(r.full_name))
      return null;
    return {
      id: String(r.id),
      fullName: r.full_name,
      private: Boolean(r.private),
      defaultBranch: typeof r.default_branch === 'string' ? r.default_branch : 'main',
      admin: r.permissions?.admin === true,
    };
  }

  /** One page (up to 100) of the repositories the account can reach. */
  async listRepositories(token: string, page: number): Promise<GitHubRepo[]> {
    const { status, json } = await this.api(
      `/user/repos?per_page=100&page=${page}&sort=full_name&affiliation=owner,collaborator,organization_member`,
      { token },
    );
    this.check(status);
    return (Array.isArray(json) ? json : [])
      .map((r) => this.toRepo(r))
      .filter((r): r is GitHubRepo => r !== null);
  }

  async getRepository(token: string, githubRepoId: string): Promise<GitHubRepo | null> {
    if (!/^\d{1,20}$/.test(githubRepoId)) return null;
    const { status, json } = await this.api(`/repositories/${githubRepoId}`, { token });
    if (status === 404) return null;
    this.check(status);
    return this.toRepo(json);
  }

  /** Installs a webhook that sends pull request events. Returns GitHub's id for it. */
  async createWebhook(
    token: string,
    fullName: string,
    url: string,
    secret: string,
  ): Promise<string> {
    if (!FULL_NAME.test(fullName)) throw new BadGatewayException('Invalid repository name');
    const { status, json } = await this.api(`/repos/${fullName}/hooks`, {
      method: 'POST',
      token,
      body: {
        name: 'web',
        active: true,
        events: ['pull_request'],
        config: { url, content_type: 'json', secret, insecure_ssl: '0' },
      },
    });
    if (status === 403 || status === 404) {
      throw new BadGatewayException(
        'GitHub would not let WorkSync add a webhook to this repository',
      );
    }
    this.check(status, [200, 201]);
    const id = (json as { id?: number | string } | null)?.id;
    if (id === undefined) throw new BadGatewayException('GitHub sent an unexpected answer');
    return String(id);
  }

  /** Best effort: failing to clean up on GitHub must never block removing things here. */
  async deleteWebhook(token: string, fullName: string, hookId: string): Promise<boolean> {
    if (!FULL_NAME.test(fullName) || !/^\d{1,20}$/.test(hookId)) return false;
    try {
      const { status } = await this.api(`/repos/${fullName}/hooks/${hookId}`, {
        method: 'DELETE',
        token,
      });
      return status === 204 || status === 404;
    } catch {
      return false;
    }
  }

  /** Best effort: removes WorkSync's access from the GitHub account. */
  async revokeGrant(token: string): Promise<boolean> {
    try {
      const { status } = await this.api(
        `/applications/${encodeURIComponent(this.config.clientId)}/grant`,
        {
          method: 'DELETE',
          basic: true,
          body: { access_token: token },
        },
      );
      return status === 204 || status === 404;
    } catch {
      return false;
    }
  }
}
