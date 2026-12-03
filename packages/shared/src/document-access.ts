import type { OrganizationRole } from './enums';
import { Permission, roleHasPermission } from './permissions';

/**
 * Who may do what with a document (ADR-028). This is ONE pure function used by both the API and
 * the collaboration server, so the two can never disagree. It only decides; the callers load the
 * facts from the database (never from the browser).
 */
export type DocumentGrant = 'VIEW' | 'COMMENT' | 'EDIT';
export type DocumentLevel = 'NONE' | DocumentGrant;

const RANK: Record<DocumentLevel, number> = { NONE: 0, VIEW: 1, COMMENT: 2, EDIT: 3 };
const lowest = (a: DocumentLevel, b: DocumentLevel): DocumentLevel => (RANK[a] <= RANK[b] ? a : b);

export interface DocumentAccessFacts {
  /** The person's role in the document's organization (they must be an active member). */
  role: OrganizationRole;
  isAuthor: boolean;
  restricted: boolean;
  /** An explicit share for this person, if any. */
  grant: DocumentGrant | null;
  /** The document belongs to an archived project: read only. */
  archived: boolean;
}

const isOrgAdmin = (role: OrganizationRole) => role === 'OWNER' || role === 'ADMIN';

/** What the organization role alone allows: Viewers can only look. A share can never go above it. */
export function roleCap(role: OrganizationRole): DocumentLevel {
  if (!roleHasPermission(role, Permission.CONTENT_READ)) return 'NONE';
  return roleHasPermission(role, Permission.CONTENT_WRITE) ? 'EDIT' : 'VIEW';
}

/**
 * The person's level on the document:
 *  - open document: everyone with the role's rights, as before sharing existed;
 *  - restricted document: only the author, organization Owners/Admins, and people it is shared
 *    with (at the level they were given). Everybody else gets NONE, which callers answer as "not found";
 *  - never above the role's cap (a Viewer stays read only), and an archived project is read only.
 */
export function documentLevel(f: DocumentAccessFacts): DocumentLevel {
  let level: DocumentLevel;
  if (!f.restricted) level = 'EDIT';
  else if (f.isAuthor || isOrgAdmin(f.role)) level = 'EDIT';
  else level = f.grant ?? 'NONE';
  level = lowest(level, roleCap(f.role));
  if (f.archived) level = lowest(level, 'VIEW');
  return level;
}

export const canViewDocument = (level: DocumentLevel) => RANK[level] >= RANK.VIEW;
export const canCommentOnDocument = (level: DocumentLevel) => RANK[level] >= RANK.COMMENT;
export const canEditDocument = (level: DocumentLevel) => RANK[level] >= RANK.EDIT;

/**
 * Sharing, un-sharing and switching "restricted" on or off: only the author and organization
 * Owners/Admins. Someone who was given EDIT cannot hand access on to others, so sharing can never
 * be used to climb to more rights.
 */
export function canShareDocument(f: DocumentAccessFacts): boolean {
  const level = documentLevel(f);
  return canEditDocument(level) && (f.isAuthor || isOrgAdmin(f.role));
}

/** The highest level a person may be given: never above what their role allows. */
export function maxGrantFor(role: OrganizationRole): DocumentGrant | null {
  const cap = roleCap(role);
  return cap === 'NONE' ? null : cap;
}

export const grantAllowedFor = (role: OrganizationRole, level: DocumentGrant): boolean => {
  const max = maxGrantFor(role);
  return max !== null && RANK[level] <= RANK[max];
};
