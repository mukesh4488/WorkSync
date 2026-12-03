import {
  canCommentOnDocument,
  canEditDocument,
  canShareDocument,
  canViewDocument,
  documentLevel,
  grantAllowedFor,
  maxGrantFor,
  type DocumentAccessFacts,
  type DocumentGrant,
  type DocumentLevel,
  type OrganizationRole,
} from '@worksync/shared';

const ROLES: OrganizationRole[] = [
  'OWNER',
  'ADMIN',
  'PROJECT_MANAGER',
  'DEVELOPER',
  'MEMBER',
  'VIEWER',
];
const GRANTS: (DocumentGrant | null)[] = [null, 'VIEW', 'COMMENT', 'EDIT'];
const RANK: Record<DocumentLevel, number> = { NONE: 0, VIEW: 1, COMMENT: 2, EDIT: 3 };

const facts = (over: Partial<DocumentAccessFacts> = {}): DocumentAccessFacts => ({
  role: 'DEVELOPER',
  isAuthor: false,
  restricted: false,
  grant: null,
  archived: false,
  ...over,
});

describe('documentLevel: open documents (behave as before sharing existed)', () => {
  it.each(['OWNER', 'ADMIN', 'PROJECT_MANAGER', 'DEVELOPER', 'MEMBER'] as const)(
    '%s can edit',
    (role) => expect(documentLevel(facts({ role }))).toBe('EDIT'),
  );
  it('Viewers can only view', () => {
    expect(documentLevel(facts({ role: 'VIEWER' }))).toBe('VIEW');
  });
  it('a share on an open document changes nothing (everyone already has access)', () => {
    expect(documentLevel(facts({ grant: 'VIEW' }))).toBe('EDIT');
  });
});

describe('documentLevel: restricted documents', () => {
  const restricted = (over: Partial<DocumentAccessFacts> = {}) =>
    facts({ restricted: true, ...over });

  it('hides the document from people with no share who are not the author or an admin', () => {
    for (const role of ['PROJECT_MANAGER', 'DEVELOPER', 'MEMBER', 'VIEWER'] as const) {
      expect(documentLevel(restricted({ role }))).toBe('NONE');
    }
  });
  it('lets the author and organization Owners/Admins in with full rights', () => {
    expect(documentLevel(restricted({ isAuthor: true }))).toBe('EDIT');
    expect(documentLevel(restricted({ role: 'ADMIN' }))).toBe('EDIT');
    expect(documentLevel(restricted({ role: 'OWNER' }))).toBe('EDIT');
  });
  it('a project manager is NOT automatically let in', () => {
    expect(documentLevel(restricted({ role: 'PROJECT_MANAGER' }))).toBe('NONE');
  });
  it('gives shared people exactly the level they were given', () => {
    expect(documentLevel(restricted({ grant: 'VIEW' }))).toBe('VIEW');
    expect(documentLevel(restricted({ grant: 'COMMENT' }))).toBe('COMMENT');
    expect(documentLevel(restricted({ grant: 'EDIT' }))).toBe('EDIT');
  });
  it('a Viewer stays read only whatever they were given, and an author Viewer too', () => {
    expect(documentLevel(restricted({ role: 'VIEWER', grant: 'EDIT' }))).toBe('VIEW');
    expect(documentLevel(restricted({ role: 'VIEWER', isAuthor: true }))).toBe('VIEW');
  });
});

describe('documentLevel: archived projects', () => {
  it('are read only for everybody, shares included', () => {
    expect(documentLevel(facts({ archived: true }))).toBe('VIEW');
    expect(documentLevel(facts({ archived: true, restricted: true, grant: 'EDIT' }))).toBe('VIEW');
  });
  it('do not open restricted documents to outsiders', () => {
    expect(documentLevel(facts({ archived: true, restricted: true }))).toBe('NONE');
  });
});

describe('documentLevel: invariants over every combination', () => {
  const all: DocumentAccessFacts[] = [];
  for (const role of ROLES)
    for (const isAuthor of [false, true])
      for (const restricted of [false, true])
        for (const grant of GRANTS)
          for (const archived of [false, true])
            all.push({ role, isAuthor, restricted, grant, archived });

  it('Viewers never exceed VIEW', () => {
    for (const f of all.filter((x) => x.role === 'VIEWER')) {
      expect(RANK[documentLevel(f)]).toBeLessThanOrEqual(RANK.VIEW);
      expect(canEditDocument(documentLevel(f))).toBe(false);
      expect(canCommentOnDocument(documentLevel(f))).toBe(false);
    }
  });
  it('archived documents are never above VIEW', () => {
    for (const f of all.filter((x) => x.archived)) {
      expect(RANK[documentLevel(f)]).toBeLessThanOrEqual(RANK.VIEW);
    }
  });
  it('a share never gives more than it says', () => {
    for (const f of all.filter((x) => x.restricted && x.grant && !x.isAuthor)) {
      if (f.role === 'OWNER' || f.role === 'ADMIN') continue; // admins have full rights anyway
      expect(RANK[documentLevel(f)]).toBeLessThanOrEqual(RANK[f.grant!]);
    }
  });
  it('a restricted document is hidden from everyone but author, admins and shared people', () => {
    for (const f of all.filter((x) => x.restricted)) {
      const mayEnter = f.isAuthor || f.role === 'OWNER' || f.role === 'ADMIN' || f.grant !== null;
      expect(canViewDocument(documentLevel(f))).toBe(mayEnter);
    }
  });
  it('removing a share can only lower access', () => {
    for (const f of all) {
      expect(RANK[documentLevel({ ...f, grant: null })]).toBeLessThanOrEqual(
        RANK[documentLevel(f)],
      );
    }
  });
});

describe('canShareDocument', () => {
  const restricted = { restricted: true } as const;
  it('is for the author and organization Owners/Admins only', () => {
    expect(canShareDocument(facts({ isAuthor: true }))).toBe(true);
    expect(canShareDocument(facts({ role: 'ADMIN' }))).toBe(true);
    expect(canShareDocument(facts({ role: 'OWNER' }))).toBe(true);
  });
  it('is not for people who were given EDIT, nor for project managers', () => {
    expect(canShareDocument(facts({ ...restricted, grant: 'EDIT' }))).toBe(false);
    expect(canShareDocument(facts({ role: 'PROJECT_MANAGER' }))).toBe(false);
    expect(canShareDocument(facts({ role: 'DEVELOPER' }))).toBe(false);
  });
  it('is not for Viewers, even the author, nor in archived projects', () => {
    expect(canShareDocument(facts({ role: 'VIEWER', isAuthor: true }))).toBe(false);
    expect(canShareDocument(facts({ isAuthor: true, archived: true }))).toBe(false);
  });
});

describe('grant limits', () => {
  it('nobody can be given more than their role allows', () => {
    expect(maxGrantFor('VIEWER')).toBe('VIEW');
    expect(grantAllowedFor('VIEWER', 'VIEW')).toBe(true);
    expect(grantAllowedFor('VIEWER', 'COMMENT')).toBe(false);
    expect(grantAllowedFor('VIEWER', 'EDIT')).toBe(false);
    expect(grantAllowedFor('MEMBER', 'EDIT')).toBe(true);
  });
});
