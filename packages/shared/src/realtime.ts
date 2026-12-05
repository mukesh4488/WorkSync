import { z } from 'zod';

/**
 * Real-time messages between the browser and the API (Socket.IO).
 *
 * Design rule: events carry NO business data, only "something changed here" hints (ids). The
 * browser then re-reads the data through the normal REST API, which checks permissions on every
 * request. So a real-time event can never leak anything the user may not read.
 */

export const REALTIME_PATH = '/api/v1/socket.io';

/** Server -> browser */
export const RT_ORG_CHANGED = 'org:changed';
export const RT_PRESENCE = 'presence:update';
export const RT_EVICTED = 'org:evicted';
/** Sent only to the one person a new notification is for. A hint: the client re-reads over REST. */
export const RT_NOTIFICATION = 'notification:created';

/** Browser -> server (each answers with an acknowledgement) */
export const RT_JOIN_ORG = 'org:join';
export const RT_JOIN_PROJECT = 'project:join';
export const RT_LEAVE_PROJECT = 'project:leave';
export const RT_FOCUS_TASK = 'presence:focus';

export interface OrgChangedEvent {
  organizationId: string;
  projectId: string | null;
  taskId: string | null;
  /** Who made the change (so the UI can say "Priya updated this"). Null for automatic changes. */
  actorId: string | null;
}

/** Ids only. No text, title or type: the client fetches the list and count through REST. */
export interface NotificationCreatedEvent {
  organizationId: string;
  notificationId: string;
}

export interface PresenceUser {
  id: string;
  name: string;
  avatarUrl: string | null;
  /** The task this person has open right now, if any. */
  taskId: string | null;
}

export interface PresenceEvent {
  projectId: string;
  users: PresenceUser[];
}

export type RealtimeAck = { ok: true } | { ok: false; error: string };

export const joinOrgPayload = z.object({ organizationId: z.uuid() });
export const joinProjectPayload = z.object({ organizationId: z.uuid(), projectId: z.uuid() });
export const focusTaskPayload = z.object({ taskId: z.uuid().nullable() });
