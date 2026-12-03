import {
  grantAllowedFor,
  type DocumentGrant,
  type DocumentGrantDto,
  type DocumentLevel,
  type MemberDto,
} from '@worksync/shared';

export const LEVEL_LABELS: Record<DocumentGrant, string> = {
  VIEW: 'Can view',
  COMMENT: 'Can comment',
  EDIT: 'Can edit',
};

export const LEVEL_ORDER: DocumentGrant[] = ['VIEW', 'COMMENT', 'EDIT'];

/** The levels this person's organization role allows (Viewers can only be given "view"). */
export function levelsFor(member: Pick<MemberDto, 'role'>): DocumentGrant[] {
  return LEVEL_ORDER.filter((level) => grantAllowedFor(member.role, level));
}

/**
 * People who can still be given access: not the author, not Owners/Admins (they can always open
 * every document), and not anyone who already has a share. A convenience only: the server checks again.
 */
export function shareCandidates(
  members: MemberDto[],
  grants: DocumentGrantDto[],
  authorId: string,
): MemberDto[] {
  const shared = new Set(grants.map((g) => g.user.id));
  return members
    .filter((m) => m.userId !== authorId && !shared.has(m.userId))
    .filter((m) => m.role !== 'OWNER' && m.role !== 'ADMIN')
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** One honest sentence about what the current person can do with this document. */
export function levelNotice(
  level: Exclude<DocumentLevel, 'NONE'>,
  archived: boolean,
): string | null {
  if (archived) return null; // the archived-project banner already says it
  if (level === 'EDIT') return null;
  if (level === 'COMMENT') return 'You can read and comment on this document, but not edit it.';
  return 'You can read this document but not edit or comment on it.';
}

/** Open (everyone) or restricted: the label shown next to the title and in lists. */
export const visibilityLabel = (restricted: boolean) =>
  restricted ? 'Restricted' : 'Everyone in the organization';
