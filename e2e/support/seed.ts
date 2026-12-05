import { expect, type APIRequestContext, type BrowserContext } from '@playwright/test';
import { CSRF } from './stack';

export const PASSWORD = 'Str0ngPassword!';
let counter = 0;

/** Unique per run and per call, so tests never depend on each other's data. */
export function unique(label: string): string {
  counter += 1;
  return `${label}-${Date.now().toString(36)}${counter}`;
}
export const emailFor = (label: string) => `${unique(label)}@example.com`;

/**
 * Test data is created through the real API, with the browser context's own cookies, so a page
 * opened afterwards in the same context is already signed in as that person. Anything the test is
 * about (a journey in the page) is NOT seeded this way.
 */
export class Api {
  constructor(readonly request: APIRequestContext) {}

  private async call<T>(
    method: 'get' | 'post' | 'patch' | 'put' | 'delete',
    path: string,
    data?: unknown,
  ) {
    const res = await this.request[method](`/api/v1${path}`, { headers: CSRF, data });
    const body = await res.json().catch(() => ({}));
    expect(
      res.ok(),
      `${method.toUpperCase()} ${path} -> ${res.status()} ${JSON.stringify(body)}`,
    ).toBe(true);
    return body as T;
  }
  get = <T>(path: string) => this.call<T>('get', path);
  post = <T>(path: string, data: unknown = {}) => this.call<T>('post', path, data);
  patch = <T>(path: string, data: unknown) => this.call<T>('patch', path, data);
}

export interface Person {
  api: Api;
  context: BrowserContext;
  id: string;
  name: string;
  email: string;
}

/** Registers a person through the API; the context is signed in as them afterwards. */
export async function signUp(context: BrowserContext, label: string): Promise<Person> {
  const api = new Api(context.request);
  const email = emailFor(label);
  const name = `${label[0]!.toUpperCase()}${label.slice(1)} Tester`;
  const { user } = await api.post<{ user: { id: string } }>('/auth/register', {
    name,
    email,
    password: PASSWORD,
  });
  return { api, context, id: user.id, name, email };
}

export interface Org {
  id: string;
  slug: string;
  name: string;
}
export async function createOrg(person: Person, label = 'Acme'): Promise<Org> {
  const { organization } = await person.api.post<{ organization: Org }>('/organizations', {
    name: `${label} ${unique('org')}`,
  });
  return organization;
}
export async function defaultWorkspaceId(person: Person, org: Org): Promise<string> {
  const { workspaces } = await person.api.get<{ workspaces: { id: string }[] }>(
    `/organizations/${org.id}/workspaces`,
  );
  return workspaces[0]!.id;
}
export async function createProject(person: Person, org: Org, name: string) {
  const workspaceId = await defaultWorkspaceId(person, org);
  const { project } = await person.api.post<{ project: { id: string; key: string; name: string } }>(
    `/organizations/${org.id}/projects`,
    { workspaceId, name },
  );
  return project;
}
export async function createTask(person: Person, org: Org, projectId: string, title: string) {
  const { task } = await person.api.post<{ task: { id: string; key: string; title: string } }>(
    `/organizations/${org.id}/projects/${projectId}/tasks`,
    { title },
  );
  return task;
}
/**
 * Makes an already-registered person a member: the owner creates an invitation (the secret comes
 * back once, exactly as the Members page shows it) and the person accepts it, as in real life.
 */
export async function addMember(owner: Person, org: Org, who: Person, role: string): Promise<void> {
  const { invitation } = await owner.api.post<{ invitation: { token: string } }>(
    `/organizations/${org.id}/invitations`,
    { email: who.email, role },
  );
  await who.api.post('/invitations/accept', { token: invitation.token });
}

export async function createChannel(
  person: Person,
  org: Org,
  name: string,
  type: 'PUBLIC' | 'PRIVATE',
  memberIds: string[] = [],
) {
  const workspaceId = await defaultWorkspaceId(person, org);
  const { channel } = await person.api.post<{ channel: { id: string; name: string } }>(
    `/organizations/${org.id}/channels`,
    { workspaceId, type, name, memberIds },
  );
  return channel;
}

export async function createDocument(person: Person, org: Org, title: string) {
  const workspaceId = await defaultWorkspaceId(person, org);
  const { document } = await person.api.post<{ document: { id: string; title: string } }>(
    `/organizations/${org.id}/documents`,
    { workspaceId, title },
  );
  return document;
}

/** A workflow that is switched ON. Definitions are validated by the server like any other. */
export async function createWorkflow(
  person: Person,
  org: Org,
  def: { name: string; trigger: unknown; actions: unknown[]; conditions?: unknown[] },
) {
  const workspaceId = await defaultWorkspaceId(person, org);
  const { workflow } = await person.api.post<{ workflow: { id: string } }>(
    `/organizations/${org.id}/workflows`,
    { workspaceId, enabled: true, conditions: [], ...def },
  );
  return workflow;
}
