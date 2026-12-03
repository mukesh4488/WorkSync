import type { Prisma } from '@worksync/database';
import { todayIso, type UserRef } from '@worksync/shared';

/** The only user fields we ever send to other people (never the password hash). */
export const userRefSelect = {
  id: true,
  name: true,
  email: true,
  avatarUrl: true,
} satisfies Prisma.UserSelect;

export function toUserRef(user: UserRef): UserRef {
  return { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl };
}

/** Database dates (no time of day) <-> "YYYY-MM-DD" strings. */
export function toDateStr(date: Date | null): string | null {
  return date ? date.toISOString().slice(0, 10) : null;
}

export function fromDateStr(value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined; // "not provided": leave unchanged
  if (value === null) return null; // "clear it"
  return new Date(`${value}T00:00:00.000Z`);
}

/** Today (UTC) as a Date, for "due before today" comparisons. */
export function todayDate(): Date {
  return new Date(`${todayIso()}T00:00:00.000Z`);
}
