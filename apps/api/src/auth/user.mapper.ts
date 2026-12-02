import type { PublicUser } from '@worksync/shared';

interface UserRow {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  timezone: string;
  createdAt: Date;
}

/** Converts a database user into the safe shape sent to clients (no passwordHash!). */
export function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    timezone: user.timezone,
    createdAt: user.createdAt.toISOString(),
  };
}
