import { Global, Injectable, Module } from '@nestjs/common';
import {
  RT_EVICTED,
  RT_ORG_CHANGED,
  RT_PRESENCE,
  type OrgChangedEvent,
  type PresenceEvent,
} from '@worksync/shared';
import type { Server } from 'socket.io';
import { PresenceTracker } from './presence';

export const orgRoom = (organizationId: string) => `org:${organizationId}`;
export const projectRoom = (projectId: string) => `project:${projectId}`;
export const userRoom = (userId: string) => `user:${userId}`;

/**
 * The part of real-time that other modules may call (publish a change, kick a user out).
 * It has no dependencies on the rest of the app, so any service can use it without creating a
 * circular import. The gateway gives it the Socket.IO server when the API starts. If real-time
 * is not running (for example in a unit test), every call quietly does nothing.
 */
@Injectable()
export class RealtimeService {
  readonly presence = new PresenceTracker();
  private server: Server | null = null;

  attach(server: Server): void {
    this.server = server;
  }

  /** Tells everyone currently watching this organization that something changed. */
  publishOrgChange(event: OrgChangedEvent): void {
    this.server?.to(orgRoom(event.organizationId)).emit(RT_ORG_CHANGED, event);
  }

  broadcastPresence(projectId: string): void {
    const payload: PresenceEvent = { projectId, users: this.presence.usersIn(projectId) };
    this.server?.to(projectRoom(projectId)).emit(RT_PRESENCE, payload);
  }

  /** Removes a connection from presence and tells the project it left. */
  dropFromPresence(socketId: string): void {
    const projectId = this.presence.leave(socketId);
    if (projectId) this.broadcastPresence(projectId);
  }

  /**
   * A member was removed (or left, or the organization was deleted): stop sending them anything
   * about that organization right away, instead of waiting for them to reconnect.
   */
  async evictUser(organizationId: string, userId: string): Promise<void> {
    if (!this.server) return;
    const sockets = await this.server.in(userRoom(userId)).fetchSockets();
    for (const socket of sockets) {
      const orgs = (socket.data as { orgs?: Set<string> }).orgs;
      if (!orgs?.has(organizationId)) continue;
      orgs.delete(organizationId);
      socket.leave(orgRoom(organizationId));
      const projectId = this.presence.projectOf(socket.id);
      if (projectId && this.presence.socketsOf(userId, organizationId).includes(socket.id)) {
        socket.leave(projectRoom(projectId));
        this.dropFromPresence(socket.id);
      }
      socket.emit(RT_EVICTED, { organizationId });
    }
  }

  /** Everyone in an organization loses their live connection to it (organization deleted). */
  async evictOrganization(organizationId: string): Promise<void> {
    if (!this.server) return;
    const sockets = await this.server.in(orgRoom(organizationId)).fetchSockets();
    const userIds = new Set(sockets.map((s) => (s.data as { userId: string }).userId));
    for (const userId of userIds) await this.evictUser(organizationId, userId);
  }

  /** Sign-out everywhere / account deactivated: close every live connection of this user. */
  async disconnectUser(userId: string): Promise<void> {
    if (!this.server) return;
    this.server.in(userRoom(userId)).disconnectSockets(true);
  }
}

@Global()
@Module({ providers: [RealtimeService], exports: [RealtimeService] })
export class RealtimeCoreModule {}
