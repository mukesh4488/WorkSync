import type { PresenceUser } from '@worksync/shared';

interface Entry {
  organizationId: string;
  projectId: string;
  taskId: string | null;
  user: { id: string; name: string; avatarUrl: string | null };
}

/**
 * Remembers who is looking at which project. One person with two browser tabs is ONE person in
 * the list. Pure in-memory logic (no network), so it is easy to test. With several API servers
 * this would move to Redis (see ADR-025).
 */
export class PresenceTracker {
  private readonly bySocket = new Map<string, Entry>();

  /** Puts a connection into a project. Returns the project it was in before, if any. */
  join(socketId: string, entry: Omit<Entry, 'taskId'>): string | null {
    const previous = this.bySocket.get(socketId)?.projectId ?? null;
    this.bySocket.set(socketId, { ...entry, taskId: null });
    return previous;
  }

  focusTask(socketId: string, taskId: string | null): string | null {
    const entry = this.bySocket.get(socketId);
    if (!entry) return null;
    entry.taskId = taskId;
    return entry.projectId;
  }

  /** Removes a connection. Returns the project it was in, if any. */
  leave(socketId: string): string | null {
    const entry = this.bySocket.get(socketId);
    this.bySocket.delete(socketId);
    return entry?.projectId ?? null;
  }

  /** Connections of one user inside one organization (used when a member is removed). */
  socketsOf(userId: string, organizationId: string): string[] {
    return [...this.bySocket.entries()]
      .filter(([, e]) => e.user.id === userId && e.organizationId === organizationId)
      .map(([id]) => id);
  }

  projectOf(socketId: string): string | null {
    return this.bySocket.get(socketId)?.projectId ?? null;
  }

  usersIn(projectId: string): PresenceUser[] {
    const users = new Map<string, PresenceUser>();
    for (const entry of this.bySocket.values()) {
      if (entry.projectId !== projectId) continue;
      const existing = users.get(entry.user.id);
      if (existing) {
        existing.taskId ??= entry.taskId;
      } else {
        users.set(entry.user.id, { ...entry.user, taskId: entry.taskId });
      }
    }
    return [...users.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
  }
}
