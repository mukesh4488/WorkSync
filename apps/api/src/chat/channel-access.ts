import {
  Permission,
  roleHasPermission,
  type ChannelMemberRole,
  type ChannelType,
  type OrganizationRole,
} from '@worksync/shared';

/**
 * WHO MAY DO WHAT in a channel (ADR-027). Pure functions with no database access, so the whole
 * rulebook can be read and tested in one place. Every service decision goes through here.
 *
 * `memberRole` is the caller's row in this channel (null = not a member). It must come from the
 * database for THIS request, never from the browser.
 */
export interface ChannelFacts {
  type: ChannelType;
  memberRole: ChannelMemberRole | null;
  orgRole: OrganizationRole;
}

const mayWrite = (f: ChannelFacts) => roleHasPermission(f.orgRole, Permission.CONTENT_WRITE);
/** Owners and Admins moderate PUBLIC channels. They get no special view of private ones. */
const isModerator = (f: ChannelFacts) => roleHasPermission(f.orgRole, Permission.WORKSPACE_MANAGE);

/** Public channels are readable by every organization member; everything else needs membership. */
export function canSee(f: ChannelFacts): boolean {
  return f.type === 'PUBLIC' || f.memberRole !== null;
}

/** Joining is only for public channels (private ones are entered by invitation, DMs by pair). */
export function canJoin(f: ChannelFacts): boolean {
  return f.type === 'PUBLIC' && f.memberRole === null && mayWrite(f);
}

/** Leaving: anything but a direct message, and only if you are in it. */
export function canLeave(f: ChannelFacts): boolean {
  return f.type !== 'DIRECT' && f.memberRole !== null;
}

export function canPost(f: ChannelFacts): boolean {
  return f.memberRole !== null && mayWrite(f);
}

/** Rename or change the description. Never for direct messages. */
export function canEditChannel(f: ChannelFacts): boolean {
  if (f.type === 'DIRECT' || !canSee(f)) return false;
  return f.memberRole === 'OWNER' || (f.type === 'PUBLIC' && isModerator(f));
}

export function canDeleteChannel(f: ChannelFacts): boolean {
  return canEditChannel(f);
}

/** Only the owner of a private channel adds or removes people. */
export function canManageMembers(f: ChannelFacts): boolean {
  return f.type === 'PRIVATE' && f.memberRole === 'OWNER';
}

export function canEditMessage(f: ChannelFacts, isAuthor: boolean): boolean {
  return isAuthor && canPost(f);
}

export function canDeleteMessage(f: ChannelFacts, isAuthor: boolean): boolean {
  if (!canSee(f) || !mayWrite(f)) return false;
  return isAuthor || f.memberRole === 'OWNER' || (f.type === 'PUBLIC' && isModerator(f));
}
