import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { createPrismaClient, type PrismaClient } from '@worksync/database';
import type { OrganizationRole } from '@worksync/shared';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { createCollaborationServer, type CollaborationServer } from '../src/server';
import { getTestDatabaseUrl } from './test-database';

export const SECRET = 'test-secret-with-at-least-thirty-two-characters!';
export const WEB_ORIGIN = 'http://localhost:5173';
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function makePrisma(): PrismaClient {
  return createPrismaClient(getTestDatabaseUrl());
}

export async function resetDatabase(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE users, organizations CASCADE');
}

let counter = 0;
export async function makeUser(prisma: PrismaClient, name: string, isActive = true) {
  counter += 1;
  return prisma.user.create({
    data: {
      name,
      email: `${name.toLowerCase()}${counter}@example.com`,
      passwordHash: 'x',
      isActive,
    },
  });
}

export interface World {
  org: { id: string };
  workspace: { id: string };
  owner: { id: string; name: string };
  editor: { id: string; name: string };
  viewer: { id: string; name: string };
  outsider: { id: string; name: string };
  doc: { id: string };
}

/** An organization with an owner, an editor and a viewer, a document, and one outsider. */
export async function seedWorld(prisma: PrismaClient): Promise<World> {
  const owner = await makeUser(prisma, 'Olivia');
  const editor = await makeUser(prisma, 'Ed');
  const viewer = await makeUser(prisma, 'Vera');
  const outsider = await makeUser(prisma, 'Olga');
  const org = await prisma.organization.create({
    data: { name: 'Acme', slug: `acme-${counter}`, ownerId: owner.id },
  });
  const members: [string, OrganizationRole][] = [
    [owner.id, 'OWNER'],
    [editor.id, 'MEMBER'],
    [viewer.id, 'VIEWER'],
  ];
  for (const [userId, role] of members) {
    await prisma.organizationMember.create({ data: { organizationId: org.id, userId, role } });
  }
  const workspace = await prisma.workspace.create({
    data: { organizationId: org.id, name: 'General', slug: 'general' },
  });
  const doc = await prisma.document.create({
    data: {
      organizationId: org.id,
      workspaceId: workspace.id,
      title: 'Plan',
      createdById: owner.id,
    },
  });
  return { org, workspace, owner, editor, viewer, outsider, doc };
}

export function tokenFor(userId: string, options: jwt.SignOptions = {}): string {
  return jwt.sign({}, SECRET, { subject: userId, expiresIn: 900, algorithm: 'HS256', ...options });
}

export function cookieFor(userId: string): string {
  return `ws_access=${tokenFor(userId)}`;
}

export async function startServer(
  prisma: PrismaClient,
  extra: Partial<Parameters<typeof createCollaborationServer>[0]> = {},
): Promise<{ collab: CollaborationServer; url: string }> {
  const collab = createCollaborationServer({
    prisma,
    jwtSecret: SECRET,
    webOrigin: WEB_ORIGIN,
    debounceMs: 50,
    maxDebounceMs: 200,
    revalidateEveryMs: 0,
    ...extra,
  });
  await collab.server.listen();
  return { collab, url: `ws://127.0.0.1:${collab.server.address.port}` };
}

export interface Client {
  provider: HocuspocusProvider;
  ydoc: Y.Doc;
  events: {
    authFailed: string[];
    stateless: unknown[];
    closes: { code: number; reason: string }[];
    scope: string[];
  };
  /** Resolves once the document has synced, or rejects if access is refused. */
  ready: Promise<void>;
  /** Connects again (a closed document connection is not reopened by itself). */
  reconnect(): void;
  destroy(): void;
}

/** A fake browser tab editing one document. Cookie and Origin are set like a real browser would. */
export function connectClient(
  url: string,
  documentId: string,
  headers: { cookie?: string; origin?: string },
): Client {
  const ydoc = new Y.Doc();
  const events: Client['events'] = { authFailed: [], stateless: [], closes: [], scope: [] };
  class BrowserSocket extends WebSocket {
    constructor(address: string | URL, protocols?: string | string[]) {
      super(address, protocols, {
        headers: {
          origin: headers.origin ?? WEB_ORIGIN,
          ...(headers.cookie ? { cookie: headers.cookie } : {}),
        },
      });
    }
  }
  let resolveReady!: () => void;
  let rejectReady!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  ready.catch(() => undefined);
  const socket = new HocuspocusProviderWebsocket({ url, WebSocketPolyfill: BrowserSocket });
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: documentId,
    document: ydoc,
    token: 'cookie',
    onSynced: () => resolveReady(),
    onAuthenticated: ({ scope }) => events.scope.push(scope),
    onAuthenticationFailed: ({ reason }) => {
      events.authFailed.push(reason);
      rejectReady(new Error(`auth failed: ${reason}`));
    },
    onClose: ({ event }) => events.closes.push({ code: event.code, reason: event.reason }),
    onStateless: ({ payload }) => events.stateless.push(JSON.parse(payload)),
  });
  provider.attach(); // connect through the socket we created
  return {
    provider,
    ydoc,
    events,
    ready,
    reconnect: () => {
      provider.detach();
      provider.attach();
    },
    destroy: () => {
      provider.destroy();
      socket.destroy();
    },
  };
}

export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  ms = 5000,
): Promise<void> {
  const start = Date.now();
  while (!(await condition())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for the condition');
    await sleep(25);
  }
}

/** Puts some text into the shared editor content (like typing a paragraph). */
export function typeText(ydoc: Y.Doc, text: string): void {
  const fragment = ydoc.getXmlFragment('default');
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  fragment.push([paragraph]);
}

export function readText(ydoc: Y.Doc): string {
  return ydoc.getXmlFragment('default').toString();
}
