import { Global, Injectable, Module } from '@nestjs/common';
import {
  RT_CHAT_CHANNELS,
  RT_CHAT_ONLINE,
  RT_CHAT_EVICTED,
  RT_EVICTED,
  RT_NOTIFICATION,
  RT_ORG_CHANGED,
  RT_PRESENCE,
  type ChatEvictedEvent,
  type ChatOnlineEvent,
  type NotificationCreatedEvent,
  type OrgChangedEvent,
  type PresenceEvent,
} from '@worksync/shared';
import type { Server } from 'socket.io';
import { OnlineTracker } from './online';
import { PresenceTracker } from './presence';

export const orgRoom = (organizationId: string) => `org:${organizationId}`;
export const projectRoom = (projectId: string) => `project:${projectId}`;
export const userRoom = (userId: string) => `user:${userId}`;
export const channelRoom = (channelId: string) => `channel:${channelId}`;

/**
 * The part of real-time that other modules may call (publish a change, kick a user out).
 * It has no dependencies on the rest of the app, so any service can use it without creating a
 * circular import. The gateway gives it the Socket.IO server when the API starts. If real-time
 * is not running (for example in a unit test), every call quietly does nothing.
 */
@Injectable()
export class RealtimeService {
  readonly presence = new PresenceTracker();
  readonly online = new OnlineTracker();
  private server: Server | null = null;

  /** True in the API process (which owns the Socket.IO server), false in the worker. */
  get isLive(): boolean {
    return this.server !== null;
  }

  attach(server: Server): void {
    this.server = server;
  }

  /** Tells everyone currently watching this organization that something changed. */
  publishOrgChange(event: OrgChangedEvent): void {
    this.server?.to(orgRoom(event.organizationId)).emit(RT_ORG_CHANGED, event);
  }

  /** Tells ONE person (every tab they have open) that a notification was created for them. */
  publishNotification(recipientId: string, event: NotificationCreatedEvent): void {
    this.server?.to(userRoom(recipientId)).emit(RT_NOTIFICATION, event);
  }

  /** Tells the organization who is online now (ids only). */
  broadcastOnline(organizationId: string): void {
    const payload: ChatOnlineEvent = {
      organizationId,
      userIds: this.online.usersIn(organizationId),
    };
    this.server?.to(orgRoom(organizationId)).emit(RT_CHAT_ONLINE, payload);
  }

  /** A connection closed: it no longer counts as online anywhere. */
  dropFromOnline(socketId: string): void {
    for (const { organizationId, userId } of this.online.organizationsOf(socketId)) {
      if (this.online.remove(organizationId, userId, socketId))
        this.broadcastOnline(organizationId);
    }
  }

  // --- Chat (ADR-027). Data goes ONLY to rooms the database check let people into.

  emitToChannel(channelId: string, event: string, payload: unknown): void {
    this.server?.to(channelRoom(channelId)).emit(event, payload);
  }

  emitToOrg(organizationId: string, event: string, payload: unknown): void {
    this.server?.to(orgRoom(organizationId)).emit(event, payload);
  }

  emitToUsers(userIds: string[], event: string, payload: unknown): void {
    if (!this.server || userIds.length === 0) return;
    this.server.to(userIds.map(userRoom)).emit(event, payload);
  }

  /** Takes one person's connections out of one channel's live room, right now. */
  async evictFromChannel(organizationId: string, channelId: string, userId: string): Promise<void> {
    if (!this.server) return;
    const sockets = await this.server.in(userRoom(userId)).fetchSockets();
    for (const socket of sockets) {
      const channels = (socket.data as { channels?: Map<string, string> }).channels;
      if (!channels?.delete(channelId)) continue;
      socket.leave(channelRoom(channelId));
      const payload: ChatEvictedEvent = { organizationId, channelId };
      socket.emit(RT_CHAT_EVICTED, payload);
    }
  }

  /** The channel no longer exists (or is no longer open to anyone): empty its live room. */
  async evictChannel(organizationId: string, channelId: string): Promise<void> {
    if (!this.server) return;
    const sockets = await this.server.in(channelRoom(channelId)).fetchSockets();
    for (const socket of sockets) {
      (socket.data as { channels?: Map<string, string> }).channels?.delete(channelId);
      socket.leave(channelRoom(channelId));
      const payload: ChatEvictedEvent = { organizationId, channelId };
      socket.emit(RT_CHAT_EVICTED, payload);
    }
  }

  /** Hint (ids only) that the channel list or one channel's details changed. */
  hintChannels(
    target: { orgId?: string; userIds?: string[]; channelId?: string },
    hint: { organizationId: string; channelId: string | null },
  ): void {
    if (target.orgId) this.emitToOrg(target.orgId, RT_CHAT_CHANNELS, hint);
    if (target.userIds) this.emitToUsers(target.userIds, RT_CHAT_CHANNELS, hint);
    if (target.channelId) this.emitToChannel(target.channelId, RT_CHAT_CHANNELS, hint);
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
      this.online.remove(organizationId, userId, socket.id);
      // Every chat room of this organization too: losing the organization loses its channels.
      const channels = (socket.data as { channels?: Map<string, string> }).channels;
      let droppedChannels = false;
      for (const [channelId, channelOrg] of channels ?? []) {
        if (channelOrg !== organizationId) continue;
        channels!.delete(channelId);
        socket.leave(channelRoom(channelId));
        droppedChannels = true;
      }
      if (droppedChannels) {
        // channelId null = every conversation of this organization.
        const payload: ChatEvictedEvent = { organizationId, channelId: null };
        socket.emit(RT_CHAT_EVICTED, payload);
      }
      const projectId = this.presence.projectOf(socket.id);
      if (projectId && this.presence.socketsOf(userId, organizationId).includes(socket.id)) {
        socket.leave(projectRoom(projectId));
        this.dropFromPresence(socket.id);
      }
      socket.emit(RT_EVICTED, { organizationId });
    }
    this.broadcastOnline(organizationId);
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
