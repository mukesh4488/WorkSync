/**
 * Who is connected right now, per organization. A person with several tabs is one person; they go
 * offline only when their last connection closes. Pure in-memory logic (no network), so it is easy
 * to test. With several API servers this would move to Redis (see ADR-025 and ADR-027).
 */
export class OnlineTracker {
  /** organization -> user -> the connections that user has open in it */
  private readonly byOrg = new Map<string, Map<string, Set<string>>>();

  /** Returns true when this made the person newly online in the organization. */
  add(organizationId: string, userId: string, socketId: string): boolean {
    let users = this.byOrg.get(organizationId);
    if (!users) this.byOrg.set(organizationId, (users = new Map()));
    let sockets = users.get(userId);
    const wasOnline = sockets !== undefined && sockets.size > 0;
    if (!sockets) users.set(userId, (sockets = new Set()));
    sockets.add(socketId);
    return !wasOnline;
  }

  /** Removes one connection from one organization. Returns true if the person went offline. */
  remove(organizationId: string, userId: string, socketId: string): boolean {
    const users = this.byOrg.get(organizationId);
    const sockets = users?.get(userId);
    if (!users || !sockets?.delete(socketId)) return false;
    if (sockets.size > 0) return false;
    users.delete(userId);
    if (users.size === 0) this.byOrg.delete(organizationId);
    return true;
  }

  /** Every organization this connection was counted in (for when it disconnects). */
  organizationsOf(socketId: string): { organizationId: string; userId: string }[] {
    const found: { organizationId: string; userId: string }[] = [];
    for (const [organizationId, users] of this.byOrg) {
      for (const [userId, sockets] of users) {
        if (sockets.has(socketId)) found.push({ organizationId, userId });
      }
    }
    return found;
  }

  usersIn(organizationId: string): string[] {
    return [...(this.byOrg.get(organizationId)?.keys() ?? [])].sort();
  }
}
