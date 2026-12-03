import type { ChannelMemberRole, ChannelType, OrganizationRole } from '@worksync/shared';
import {
  canDeleteChannel,
  canDeleteMessage,
  canEditChannel,
  canEditMessage,
  canJoin,
  canLeave,
  canManageMembers,
  canPost,
  canSee,
  type ChannelFacts,
} from './channel-access';

const facts = (
  type: ChannelType,
  memberRole: ChannelMemberRole | null,
  orgRole: OrganizationRole = 'MEMBER',
): ChannelFacts => ({ type, memberRole, orgRole });

const ROLES: OrganizationRole[] = [
  'OWNER',
  'ADMIN',
  'PROJECT_MANAGER',
  'DEVELOPER',
  'MEMBER',
  'VIEWER',
];

describe('channel access rules', () => {
  describe('seeing a channel', () => {
    it.each(ROLES)('%s can read a public channel without joining', (role) => {
      expect(canSee(facts('PUBLIC', null, role))).toBe(true);
    });

    // The most important privacy rule: seniority never grants a view into private conversations.
    it.each(ROLES)('%s who is NOT a member cannot see a private channel', (role) => {
      expect(canSee(facts('PRIVATE', null, role))).toBe(false);
    });
    it.each(ROLES)('%s who is NOT a party cannot see a direct message', (role) => {
      expect(canSee(facts('DIRECT', null, role))).toBe(false);
    });

    it('members see private channels and direct messages', () => {
      expect(canSee(facts('PRIVATE', 'MEMBER'))).toBe(true);
      expect(canSee(facts('DIRECT', 'MEMBER'))).toBe(true);
    });
  });

  describe('posting', () => {
    it('needs membership: reading a public channel is not enough', () => {
      expect(canPost(facts('PUBLIC', null))).toBe(false);
      expect(canPost(facts('PUBLIC', null, 'OWNER'))).toBe(false);
    });
    it('members can post, except Viewers', () => {
      for (const type of ['PUBLIC', 'PRIVATE', 'DIRECT'] as const) {
        expect(canPost(facts(type, 'MEMBER', 'DEVELOPER'))).toBe(true);
        expect(canPost(facts(type, 'MEMBER', 'VIEWER'))).toBe(false);
      }
    });
  });

  describe('joining and leaving', () => {
    it('only public channels can be joined, and not by Viewers', () => {
      expect(canJoin(facts('PUBLIC', null))).toBe(true);
      expect(canJoin(facts('PUBLIC', null, 'VIEWER'))).toBe(false);
      expect(canJoin(facts('PUBLIC', 'MEMBER'))).toBe(false); // already in
      expect(canJoin(facts('PRIVATE', null, 'OWNER'))).toBe(false);
      expect(canJoin(facts('DIRECT', null, 'OWNER'))).toBe(false);
    });
    it('direct messages cannot be left', () => {
      expect(canLeave(facts('DIRECT', 'MEMBER'))).toBe(false);
      expect(canLeave(facts('PRIVATE', 'MEMBER'))).toBe(true);
      expect(canLeave(facts('PUBLIC', 'MEMBER'))).toBe(true);
      expect(canLeave(facts('PUBLIC', null))).toBe(false);
    });
  });

  describe('managing a channel', () => {
    it('the channel owner can rename and delete public and private channels', () => {
      for (const type of ['PUBLIC', 'PRIVATE'] as const) {
        expect(canEditChannel(facts(type, 'OWNER'))).toBe(true);
        expect(canDeleteChannel(facts(type, 'OWNER'))).toBe(true);
        expect(canEditChannel(facts(type, 'MEMBER'))).toBe(false);
      }
    });
    it('organization Owner and Admin moderate PUBLIC channels only', () => {
      expect(canEditChannel(facts('PUBLIC', null, 'OWNER'))).toBe(true);
      expect(canDeleteChannel(facts('PUBLIC', null, 'ADMIN'))).toBe(true);
      expect(canEditChannel(facts('PUBLIC', null, 'PROJECT_MANAGER'))).toBe(false);
      expect(canEditChannel(facts('PRIVATE', null, 'OWNER'))).toBe(false);
      expect(canDeleteChannel(facts('PRIVATE', null, 'ADMIN'))).toBe(false);
    });
    it('direct messages can never be renamed or deleted, even by their parties', () => {
      for (const role of ROLES) {
        expect(canEditChannel(facts('DIRECT', 'OWNER', role))).toBe(false);
        expect(canDeleteChannel(facts('DIRECT', 'MEMBER', role))).toBe(false);
      }
    });
    it('only the owner of a PRIVATE channel manages its people', () => {
      expect(canManageMembers(facts('PRIVATE', 'OWNER'))).toBe(true);
      expect(canManageMembers(facts('PRIVATE', 'MEMBER'))).toBe(false);
      expect(canManageMembers(facts('PRIVATE', null, 'OWNER'))).toBe(false);
      expect(canManageMembers(facts('PUBLIC', 'OWNER'))).toBe(false);
      expect(canManageMembers(facts('DIRECT', 'OWNER'))).toBe(false);
    });
  });

  describe('messages', () => {
    it('only the author edits, and only while able to post', () => {
      expect(canEditMessage(facts('PUBLIC', 'MEMBER'), true)).toBe(true);
      expect(canEditMessage(facts('PUBLIC', 'MEMBER'), false)).toBe(false);
      expect(canEditMessage(facts('PUBLIC', 'OWNER'), false)).toBe(false); // owners do not rewrite others
      expect(canEditMessage(facts('PUBLIC', null), true)).toBe(false); // left the channel
      expect(canEditMessage(facts('PUBLIC', 'MEMBER', 'VIEWER'), true)).toBe(false);
    });
    it('author, channel owner, or (public only) organization Admin delete', () => {
      expect(canDeleteMessage(facts('PRIVATE', 'MEMBER'), true)).toBe(true);
      expect(canDeleteMessage(facts('PRIVATE', 'OWNER'), false)).toBe(true);
      expect(canDeleteMessage(facts('PRIVATE', 'MEMBER'), false)).toBe(false);
      expect(canDeleteMessage(facts('PUBLIC', null, 'ADMIN'), false)).toBe(true);
      expect(canDeleteMessage(facts('PUBLIC', null, 'DEVELOPER'), false)).toBe(false);
      // An Admin outside a private channel or DM has no say at all.
      expect(canDeleteMessage(facts('PRIVATE', null, 'ADMIN'), false)).toBe(false);
      expect(canDeleteMessage(facts('DIRECT', null, 'OWNER'), false)).toBe(false);
    });
    it('a Viewer cannot delete even their own old message', () => {
      expect(canDeleteMessage(facts('PUBLIC', 'MEMBER', 'VIEWER'), true)).toBe(false);
    });
  });
});
