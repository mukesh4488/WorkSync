import type { DocumentGrantDto, MemberDto } from '@worksync/shared';
import { describe, expect, it } from 'vitest';
import { levelNotice, levelsFor, shareCandidates } from './sharing-logic';

const member = (id: string, role: MemberDto['role'], name = id): MemberDto => ({
  userId: id,
  name,
  email: `${id}@example.com`,
  avatarUrl: null,
  role,
  joinedAt: '2026-01-01T00:00:00.000Z',
});
const grant = (id: string): DocumentGrantDto => ({
  user: { id, name: id, email: `${id}@example.com`, avatarUrl: null },
  level: 'VIEW',
  createdAt: '2026-01-01T00:00:00.000Z',
});

describe('levelsFor', () => {
  it('gives Viewers only "view" and everyone else all three', () => {
    expect(levelsFor({ role: 'VIEWER' })).toEqual(['VIEW']);
    expect(levelsFor({ role: 'MEMBER' })).toEqual(['VIEW', 'COMMENT', 'EDIT']);
  });
});

describe('shareCandidates', () => {
  const members = [
    member('author', 'MEMBER'),
    member('boss', 'OWNER'),
    member('adm', 'ADMIN'),
    member('dev', 'DEVELOPER', 'Zed'),
    member('ann', 'MEMBER', 'Ann'),
    member('vic', 'VIEWER', 'Vic'),
    member('shared', 'MEMBER'),
  ];
  it('leaves out the author, owners, admins and people who already have a share', () => {
    const ids = shareCandidates(members, [grant('shared')], 'author').map((m) => m.userId);
    expect(ids).toEqual(['ann', 'vic', 'dev']);
  });
});

describe('levelNotice', () => {
  it('says nothing for editors and for archived documents', () => {
    expect(levelNotice('EDIT', false)).toBeNull();
    expect(levelNotice('VIEW', true)).toBeNull();
  });
  it('explains comment-only and view-only access', () => {
    expect(levelNotice('COMMENT', false)).toMatch(/comment/);
    expect(levelNotice('VIEW', false)).toMatch(/not edit or comment/);
  });
});
