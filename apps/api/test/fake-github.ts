import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeRepo {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
  permissions: { admin: boolean };
}
export interface FakeHook {
  id: number;
  repo: string;
  url: string;
  secret: string;
  events: string[];
}

/**
 * A stand-in for GitHub, used by tests so nothing ever touches the real service.
 * Codes look like "code-<login>"; the matching token is "tok-<login>".
 */
interface FakeBody {
  code?: string;
  access_token?: string;
  events?: string[];
  config?: { url?: string; secret?: string };
}

export class FakeGitHub {
  readonly users = new Map<string, { id: number; login: string }>();
  repos: FakeRepo[] = [];
  hooks: FakeHook[] = [];
  revoked: string[] = [];
  /** Every Authorization header seen, so tests can check the token travelled only there. */
  seen: { method: string; path: string; auth?: string }[] = [];
  failHookCreate = false;
  private nextHook = 1000;
  private server!: Server;
  url = '';

  addUser(login: string, id: number): void {
    this.users.set(login, { id, login });
  }

  reset(): void {
    this.repos = [];
    this.hooks = [];
    this.revoked = [];
    this.seen = [];
    this.failHookCreate = false;
  }

  async start(port = 0): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(port, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private async body(req: IncomingMessage): Promise<FakeBody> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      return JSON.parse(Buffer.concat(chunks).toString() || '{}');
    } catch {
      return {};
    }
  }

  private async handle(req: IncomingMessage, res: import('node:http').ServerResponse) {
    const path = req.url ?? '';
    const method = req.method ?? 'GET';
    this.seen.push({ method, path, auth: req.headers.authorization });
    const send = (status: number, json?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(json === undefined ? '' : JSON.stringify(json));
    };
    const login = req.headers.authorization?.replace(/^Bearer tok-/, '');
    const user = login ? this.users.get(login) : undefined;
    const body = method === 'GET' ? {} : await this.body(req);

    if (method === 'POST' && path === '/login/oauth/access_token') {
      const code = String(body.code ?? '');
      const who = code.startsWith('code-') ? code.slice(5) : '';
      return this.users.has(who)
        ? send(200, { access_token: `tok-${who}`, token_type: 'bearer' })
        : send(200, { error: 'bad_verification_code' });
    }
    if (method === 'DELETE' && path.startsWith('/applications/')) {
      this.revoked.push(String(body.access_token));
      return send(204);
    }
    if (!user) return send(401, { message: 'Bad credentials' });
    if (method === 'GET' && path === '/user') return send(200, user);
    if (method === 'GET' && path.startsWith('/user/repos')) return send(200, this.repos);
    const one = /^\/repositories\/(\d+)$/.exec(path);
    if (method === 'GET' && one) {
      const repo = this.repos.find((r) => String(r.id) === one[1]);
      return repo ? send(200, repo) : send(404, { message: 'Not Found' });
    }
    const create = /^\/repos\/([^/]+\/[^/]+)\/hooks$/.exec(path);
    if (method === 'POST' && create) {
      if (this.failHookCreate) return send(403, { message: 'Forbidden' });
      const hook: FakeHook = {
        id: this.nextHook++,
        repo: create[1]!,
        url: body.config?.url ?? '',
        secret: body.config?.secret ?? '',
        events: body.events ?? [],
      };
      this.hooks.push(hook);
      return send(201, { id: hook.id });
    }
    const del = /^\/repos\/([^/]+\/[^/]+)\/hooks\/(\d+)$/.exec(path);
    if (method === 'DELETE' && del) {
      this.hooks = this.hooks.filter((h) => String(h.id) !== del[2]);
      return send(204);
    }
    return send(404, { message: 'Not Found' });
  }
}

export const fakeRepo = (id: number, fullName: string, admin = true): FakeRepo => ({
  id,
  full_name: fullName,
  private: true,
  default_branch: 'main',
  permissions: { admin },
});
