import { Server, type Connection, type onAuthenticatePayload } from '@hocuspocus/server';
import type { PrismaClient } from '@worksync/database';
import {
  collabRequestSchema,
  DOCUMENT_FRAGMENT,
  DOCUMENT_MAX_BYTES,
  readCookie,
  type CollabReply,
} from '@worksync/shared';
import * as Y from 'yjs';
import { resolveAccess, verifyAccessToken, type DocumentAccess } from './access';
import { maybeSaveAutoVersion, saveVersion } from './versions';

const ACCESS_COOKIE = 'ws_access';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A person may save a named version at most this often (per connection). */
const MANUAL_VERSION_GAP_MS = 3_000;
const FORBIDDEN = { code: 4403, reason: 'Forbidden' };
const TOO_LARGE = { code: 4413, reason: 'Document too large' };

export interface CollaborationOptions {
  prisma: PrismaClient;
  jwtSecret: string;
  /** The website's address; browsers connecting from anywhere else are refused. */
  webOrigin: string;
  port?: number;
  address?: string;
  /** How long to wait after the last edit before saving (ms). */
  debounceMs?: number;
  maxDebounceMs?: number;
  /** How often to re-check that connected people still have access (ms). 0 disables. */
  revalidateEveryMs?: number;
  log?: (message: string) => void;
}

export interface CollaborationServer {
  server: Server<DocumentAccess>;
  /** Closes the connection of everyone who lost access (removed, deactivated, document deleted). */
  revalidateConnections(): Promise<number>;
  stop(): Promise<void>;
}

/**
 * The collaboration server. People edit documents together here (Yjs merges their changes), and
 * the result is saved to the database.
 *
 * Security: every connection is authenticated with the same login cookie as the API; access is
 * decided from the database (organization membership, role, archived project); Viewers get a
 * read-only connection; cursor names are set by the server, never by the browser; connections from
 * other websites are refused; access is re-checked regularly while connected.
 */
export function createCollaborationServer(options: CollaborationOptions): CollaborationServer {
  const { prisma, jwtSecret } = options;
  const allowedOrigin = new URL(options.webOrigin).origin;
  const log = options.log ?? (() => undefined);
  const lastManualSave = new WeakMap<Connection, number>();

  const server = new Server<DocumentAccess>({
    port: options.port ?? 0,
    address: options.address ?? '127.0.0.1',
    quiet: true,
    stopOnSignals: false,
    debounce: options.debounceMs ?? 2_000,
    maxDebounce: options.maxDebounceMs ?? 10_000,
    // Updates bigger than this are refused before they are read into memory.
    websocketOptions: { maxPayload: 2 * 1024 * 1024 },

    // GET /health for the container health check: 200 while the database answers, else 503.
    async onRequest({ request, response }) {
      if (request.method !== 'GET' || request.url?.split('?')[0] !== '/health') return;
      const databaseUp = await prisma.$queryRaw`SELECT 1`.then(
        () => true,
        () => false,
      );
      response.writeHead(databaseUp ? 200 : 503, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      response.end(
        JSON.stringify({
          service: 'collaboration',
          status: databaseUp ? 'ok' : 'unavailable',
          database: databaseUp ? 'up' : 'down',
        }),
      );
      throw null; // the answer is sent; stops Hocuspocus' default reply (its convention, as in onUpgrade)
    },

    async onUpgrade({ request, socket }) {
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== allowedOrigin) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        throw null; // stops the handshake quietly (Hocuspocus convention)
      }
    },

    async onAuthenticate(data: onAuthenticatePayload<DocumentAccess>): Promise<DocumentAccess> {
      const { documentName, requestHeaders, connectionConfig } = data;
      if (!UUID.test(documentName)) throw new Error('Forbidden');
      const token = readCookie(requestHeaders.get('cookie') ?? undefined, ACCESS_COOKIE);
      const userId = token ? verifyAccessToken(token, jwtSecret) : null;
      if (!userId) throw new Error('Forbidden');
      const access = await resolveAccess(prisma, userId, documentName);
      if (!access) throw new Error('Forbidden'); // same answer for "missing" and "not yours"
      connectionConfig.readOnly = access.readOnly;
      return access; // becomes the connection's context
    },

    async onLoadDocument({ document, documentName }) {
      const row = await prisma.document.findFirst({
        where: { id: documentName, deletedAt: null },
        select: { yjsState: true },
      });
      if (row?.yjsState && row.yjsState.length > 0) Y.applyUpdate(document, row.yjsState);
      return document;
    },

    async onStoreDocument({ document, documentName }) {
      const state = Y.encodeStateAsUpdate(document);
      if (state.length > DOCUMENT_MAX_BYTES) {
        // Refuse to save an oversized document: keep the last good copy and disconnect everyone.
        log(`Document ${documentName} is too large (${state.length} bytes); not saved`);
        for (const connection of document.getConnections()) connection.close(TOO_LARGE);
        return;
      }
      const saved = await prisma.document.updateMany({
        where: { id: documentName, deletedAt: null },
        data: { yjsState: Buffer.from(state) },
      });
      if (saved.count === 0) {
        for (const connection of document.getConnections()) connection.close(FORBIDDEN);
        return;
      }
      if (document.getXmlFragment(DOCUMENT_FRAGMENT).length > 0) {
        await maybeSaveAutoVersion(prisma, documentName, state);
      }
    },

    async onStateless({ connection, document, payload }) {
      const reply = (message: CollabReply) => connection.sendStateless(JSON.stringify(message));
      let json: unknown;
      try {
        json = JSON.parse(payload);
      } catch {
        return reply({ type: 'error', message: 'Invalid request' });
      }
      const request = collabRequestSchema.safeParse(json);
      if (!request.success) return reply({ type: 'error', message: 'Invalid request' });

      if (connection.readOnly)
        return reply({ type: 'error', message: 'You can only view this document' });
      const now = Date.now();
      if (now - (lastManualSave.get(connection) ?? 0) < MANUAL_VERSION_GAP_MS) {
        return reply({ type: 'error', message: 'Please wait a moment before saving again' });
      }
      lastManualSave.set(connection, now);

      const state = Y.encodeStateAsUpdate(document);
      if (state.length > DOCUMENT_MAX_BYTES)
        return reply({ type: 'error', message: 'Document too large' });
      const versionId = await saveVersion(prisma, document.name, state, {
        label: request.data.label || 'Saved version',
        userId: connection.context.userId,
      });
      reply({ type: 'version_saved', versionId });
    },

    // Cursor labels come from the database, not from the browser, so nobody can pose as someone else.
    async beforeHandleAwareness({ states, context }) {
      if (!context) return;
      for (const state of states.values()) {
        const user = state.user as Record<string, unknown> | undefined;
        if (user && typeof user === 'object') {
          user.name = context.userName;
          user.userId = context.userId;
        }
      }
    },
  });

  async function revalidateConnections(): Promise<number> {
    let closed = 0;
    for (const document of server.hocuspocus.documents.values()) {
      for (const connection of document.getConnections()) {
        const access = await resolveAccess(prisma, connection.context.userId, document.name);
        if (!access) {
          connection.close(FORBIDDEN);
          closed += 1;
        } else if (access.readOnly !== connection.readOnly) {
          // Rights changed (for example the project was archived): reconnecting applies them.
          connection.close(FORBIDDEN);
          closed += 1;
        }
      }
    }
    return closed;
  }

  const every = options.revalidateEveryMs ?? 10_000;
  const timer =
    every > 0
      ? setInterval(() => {
          revalidateConnections().catch((e) => log(`Re-check failed: ${String(e)}`));
        }, every)
      : null;
  timer?.unref();

  return {
    server,
    revalidateConnections,
    async stop() {
      if (timer) clearInterval(timer);
      server.hocuspocus.flushPendingStores();
      await server.destroy();
    },
  };
}
