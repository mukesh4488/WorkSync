import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { CollabReply } from '@worksync/shared';
import * as Y from 'yjs';
import { ApiError } from '@/lib/api';
import { documentsApi } from './documents-api';

export type SessionStatus = 'connecting' | 'connected' | 'offline' | 'denied';
export type SessionProblem = 'none' | 'no_access' | 'too_large';

export interface CollabPeer {
  id: string;
  name: string;
  color: string;
}

export interface SessionState {
  status: SessionStatus;
  /** The server said this connection may only read (Viewer, or archived project). */
  readOnly: boolean;
  /** Edits made here that the server has not confirmed yet. */
  unsynced: number;
  synced: boolean;
  peers: CollabPeer[];
  problem: SessionProblem;
}

export const INITIAL_STATE: SessionState = {
  status: 'connecting',
  readOnly: false,
  unsynced: 0,
  synced: false,
  peers: [],
  problem: 'none',
};

const MAX_RECHECKS = 3;
const VERSION_REPLY_TIMEOUT_MS = 10_000;

/** ws://host/collab (or wss:// on https). The dev server / reverse proxy forwards it. */
export function collabUrl(): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${window.location.host}/collab`;
}

/**
 * One person's live connection to one document: the shared Yjs content, the connection to the
 * collaboration server, who else is here, and what to do when access changes. The page and editor
 * only look at `getState()`.
 */
export class CollabSession {
  readonly ydoc = new Y.Doc();
  readonly provider: HocuspocusProvider;
  private readonly socket: HocuspocusProviderWebsocket;
  private state: SessionState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private rechecking = false;
  private rechecks = 0;
  private wasConnected = false;
  private pendingVersion: {
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  constructor(
    private readonly orgId: string,
    private readonly docId: string,
    url: string = collabUrl(),
  ) {
    this.socket = new HocuspocusProviderWebsocket({ url });
    this.provider = new HocuspocusProvider({
      websocketProvider: this.socket,
      name: docId,
      document: this.ydoc,
      // The login cookie travels with the connection; this value only has to be non-empty.
      token: 'cookie',
      onStatus: ({ status }) => {
        if (this.state.status === 'denied') return;
        if (status === 'connecting')
          this.set({ status: this.wasConnected ? 'offline' : 'connecting' });
        if (status === 'disconnected') this.set({ status: 'offline' });
      },
      onAuthenticated: ({ scope }) => {
        this.wasConnected = true;
        this.rechecks = 0;
        this.set({ status: 'connected', readOnly: scope === 'readonly' });
      },
      onAuthenticationFailed: () => void this.recheckAccess(),
      onClose: ({ event }) => {
        if (event.reason === 'Forbidden') void this.recheckAccess();
        if (event.reason === 'Document too large')
          this.set({ problem: 'too_large', readOnly: true });
      },
      onSynced: ({ state }) => this.set({ synced: state }),
      onUnsyncedChanges: ({ number }) => this.set({ unsynced: number }),
      onAwarenessChange: ({ states }) => this.updatePeers(states),
      onStateless: ({ payload }) => this.handleReply(payload),
    });
  }

  // ------------------------------------------------------------- state store

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getState = (): SessionState => this.state;

  private set(patch: Partial<SessionState>): void {
    const next = { ...this.state, ...patch };
    if (
      Object.keys(patch).every((k) =>
        Object.is(next[k as keyof SessionState], this.state[k as keyof SessionState]),
      )
    )
      return;
    this.state = next;
    this.listeners.forEach((listener) => listener());
  }

  start(): void {
    this.provider.attach();
  }

  destroy(): void {
    if (this.pendingVersion) clearTimeout(this.pendingVersion.timer);
    this.provider.destroy();
    this.socket.destroy();
    this.ydoc.destroy();
  }

  // ----------------------------------------------------------------- others

  private updatePeers(states: { clientId: number; [key: string]: unknown }[]): void {
    const peers = new Map<string, CollabPeer>();
    for (const state of states) {
      if (state.clientId === this.ydoc.clientID) continue;
      const user = state.user as { name?: string; color?: string; userId?: string } | undefined;
      if (!user?.name) continue;
      const id = user.userId ?? user.name;
      if (!peers.has(id)) peers.set(id, { id, name: user.name, color: user.color ?? '#64748b' });
    }
    this.set({ peers: [...peers.values()].sort((a, b) => a.name.localeCompare(b.name)) });
  }

  // ----------------------------------------------------------------- access

  /**
   * The server refused or ended the connection. Ask the normal API what is going on: if the
   * document is gone or no longer ours, say so; otherwise (expired login, changed rights) the API
   * call renews the session and we connect again to pick up the new rights.
   */
  private async recheckAccess(): Promise<void> {
    if (this.rechecking) return;
    this.rechecking = true;
    try {
      await documentsApi.get(this.orgId, this.docId);
      if (this.rechecks < MAX_RECHECKS) {
        this.rechecks += 1;
        this.provider.detach();
        this.provider.attach();
      } else {
        this.set({ status: 'offline' });
      }
    } catch (error) {
      const gone = error instanceof ApiError && [400, 403, 404].includes(error.status);
      this.set(gone ? { status: 'denied', problem: 'no_access' } : { status: 'offline' });
    } finally {
      this.rechecking = false;
    }
  }

  // --------------------------------------------------------------- versions

  /** Asks the server to save the current content as a named version. */
  saveVersion(label?: string): Promise<void> {
    if (this.pendingVersion) return Promise.reject(new Error('Already saving a version'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingVersion = null;
        reject(new Error('The server did not answer. Try again.'));
      }, VERSION_REPLY_TIMEOUT_MS);
      this.pendingVersion = { resolve, reject, timer };
      this.provider.sendStateless(
        JSON.stringify({ type: 'save_version', label: label || undefined }),
      );
    });
  }

  private handleReply(payload: string): void {
    const pending = this.pendingVersion;
    if (!pending) return;
    let reply: CollabReply;
    try {
      reply = JSON.parse(payload) as CollabReply;
    } catch {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingVersion = null;
    if (reply.type === 'version_saved') pending.resolve();
    else pending.reject(new Error(reply.message));
  }
}

// ------------------------------------------------------------------ registry

interface Entry {
  session: CollabSession;
  refs: number;
  destroyTimer: ReturnType<typeof setTimeout> | null;
}
const entries = new Map<string, Entry>();
const registryListeners = new Set<() => void>();
/** Short grace period, so a quick unmount/remount (React development mode, tab switch) reuses the connection. */
const DESTROY_DELAY_MS = 500;

const key = (orgId: string, docId: string) => `${orgId}/${docId}`;
const notify = () => registryListeners.forEach((l) => l());

export const registry = {
  subscribe(listener: () => void): () => void {
    registryListeners.add(listener);
    return () => registryListeners.delete(listener);
  },
  get(orgId: string, docId: string): CollabSession | undefined {
    return entries.get(key(orgId, docId))?.session;
  },
  acquire(orgId: string, docId: string): void {
    const k = key(orgId, docId);
    let entry = entries.get(k);
    if (!entry) {
      entry = { session: new CollabSession(orgId, docId), refs: 0, destroyTimer: null };
      entries.set(k, entry);
      entry.session.start();
    }
    if (entry.destroyTimer) clearTimeout(entry.destroyTimer);
    entry.destroyTimer = null;
    entry.refs += 1;
    notify();
  },
  release(orgId: string, docId: string): void {
    const k = key(orgId, docId);
    const entry = entries.get(k);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    entry.destroyTimer = setTimeout(() => {
      entry.session.destroy();
      entries.delete(k);
      notify();
    }, DESTROY_DELAY_MS);
  },
};
