import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  DocumentCommentDto,
  DocumentDto,
  DocumentGrantDto,
  MemberDto,
  OrganizationRole,
} from '@worksync/shared';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOrgContext, OrgContext } from '@/features/organizations/org-context';
import { CommentsPanel } from './comments-panel';
import { ShareDialog } from './share-dialog';

const api = vi.hoisted(() => ({
  comments: vi.fn(),
  addComment: vi.fn(),
  updateComment: vi.fn(),
  removeComment: vi.fn(),
  grants: vi.fn(),
  share: vi.fn(),
  unshare: vi.fn(),
  setRestricted: vi.fn(),
}));
vi.mock('./documents-api', () => ({ documentsApi: api }));
vi.mock('@/features/organizations/use-organizations', () => ({
  useMembers: () => ({ data: members }),
}));
vi.mock('@/features/auth/use-auth', () => ({ useUser: () => ({ id: 'me', name: 'Me' }) }));

const ref = (id: string, name = id) => ({ id, name, email: `${id}@example.com`, avatarUrl: null });
const members: MemberDto[] = [
  ['me', 'MEMBER'],
  ['boss', 'OWNER'],
  ['dev', 'DEVELOPER'],
  ['vic', 'VIEWER'],
].map(([userId, role]) => ({
  userId: userId!,
  name: userId!.toUpperCase(),
  email: `${userId}@example.com`,
  avatarUrl: null,
  role: role as OrganizationRole,
  joinedAt: '2026-01-01T00:00:00.000Z',
}));

const doc = (over: Partial<DocumentDto> = {}): DocumentDto => ({
  id: 'd1',
  title: 'Plan',
  workspaceId: 'w1',
  project: null,
  readOnly: false,
  restricted: false,
  myLevel: 'EDIT',
  canShare: true,
  createdBy: ref('me', 'Me'),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});
const comment = (over: Partial<DocumentCommentDto> = {}): DocumentCommentDto => ({
  id: 'c1',
  documentId: 'd1',
  author: ref('dev', 'Dev'),
  body: 'Looks good',
  editedAt: null,
  resolved: false,
  createdAt: '2026-01-01T10:00:00.000Z',
  canEdit: false,
  canDelete: false,
  ...over,
});

function show(ui: ReactElement, role: OrganizationRole = 'MEMBER') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const org = { id: 'o1', name: 'Acme', slug: 'acme', role, createdAt: '2026-01-01T00:00:00.000Z' };
  return render(
    <QueryClientProvider client={qc}>
      <OrgContext.Provider value={buildOrgContext(org)}>{ui}</OrgContext.Provider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  // jsdom lacks these; the dropdown (Radix Select) needs them to open.
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
  vi.clearAllMocks();
  api.comments.mockResolvedValue([]);
  api.grants.mockResolvedValue([]);
  api.setRestricted.mockResolvedValue(doc({ restricted: true }));
});

describe('CommentsPanel', () => {
  it('shows comments as plain text, never as HTML', async () => {
    api.comments.mockResolvedValue([comment({ body: '<img src=x onerror=alert(1)>' })]);
    const { container } = show(<CommentsPanel doc={doc()} />);
    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });

  it('lets someone with comment rights write a comment', async () => {
    api.addComment.mockResolvedValue(comment());
    show(<CommentsPanel doc={doc({ myLevel: 'COMMENT' })} />);
    fireEvent.change(await screen.findByLabelText('Write a comment'), {
      target: { value: ' Nice ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
    await waitFor(() => expect(api.addComment).toHaveBeenCalledWith('o1', 'd1', 'Nice'));
  });

  it('shows no comment box to view-only people, Viewers and in archived projects', async () => {
    const { unmount } = show(<CommentsPanel doc={doc({ myLevel: 'VIEW' })} />);
    await screen.findByText('No comments yet.');
    expect(screen.queryByLabelText('Write a comment')).toBeNull();
    unmount();
    const second = show(<CommentsPanel doc={doc()} />, 'VIEWER');
    await screen.findByText('No comments yet.');
    expect(screen.queryByLabelText('Write a comment')).toBeNull();
    second.unmount();
    show(<CommentsPanel doc={doc({ readOnly: true })} />);
    await screen.findByText('No comments yet.');
    expect(screen.queryByLabelText('Write a comment')).toBeNull();
    expect(screen.getByText(/read-only/)).toBeTruthy();
  });

  it('offers edit and delete only where the server said they are allowed', async () => {
    api.comments.mockResolvedValue([
      comment({ id: 'a', body: 'mine', canEdit: true, canDelete: true }),
      comment({ id: 'b', body: 'theirs', canEdit: false, canDelete: false }),
    ]);
    show(<CommentsPanel doc={doc()} />);
    await screen.findByText('mine');
    expect(screen.getAllByRole('button', { name: 'Edit comment' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Delete comment' })).toHaveLength(1);
  });

  it('hides resolved comments until asked', async () => {
    api.comments.mockResolvedValue([
      comment({ id: 'a', body: 'open one' }),
      comment({ id: 'b', body: 'done one', resolved: true }),
    ]);
    show(<CommentsPanel doc={doc()} />);
    await screen.findByText('open one');
    expect(screen.queryByText('done one')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Show resolved \(1\)/ }));
    expect(screen.getByText('done one')).toBeTruthy();
  });
});

describe('ShareDialog', () => {
  const grant = (id: string, level: DocumentGrantDto['level'] = 'VIEW'): DocumentGrantDto => ({
    user: ref(id, id.toUpperCase()),
    level,
    createdAt: '2026-01-01T00:00:00.000Z',
  });

  it('explains that an open document is visible to everyone and hides the people list', () => {
    show(<ShareDialog doc={doc()} open onOpenChange={() => undefined} />);
    expect(screen.getByText(/Everyone in the organization can open this document/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'People with access' })).toBeNull();
  });

  it('switches restricted on through the API', async () => {
    show(<ShareDialog doc={doc()} open onOpenChange={() => undefined} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Restricted' }));
    await waitFor(() => expect(api.setRestricted).toHaveBeenCalledWith('o1', 'd1', true));
  });

  it('lists the author and shared people when restricted, and can remove one', async () => {
    api.grants.mockResolvedValue([grant('dev', 'EDIT')]);
    api.unshare.mockResolvedValue([]);
    show(<ShareDialog doc={doc({ restricted: true })} open onOpenChange={() => undefined} />);
    expect(await screen.findByText('DEV')).toBeTruthy();
    expect(screen.getByText('Author')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove DEV' }));
    await waitFor(() => expect(api.unshare).toHaveBeenCalledWith('o1', 'd1', 'dev'));
  });

  it('does not offer the owner, the author or people who already have access', async () => {
    api.grants.mockResolvedValue([grant('dev')]);
    show(<ShareDialog doc={doc({ restricted: true })} open onOpenChange={() => undefined} />);
    await screen.findByText('DEV');
    fireEvent.click(screen.getByRole('combobox', { name: 'Person to add' }));
    const options = (await screen.findAllByRole('option')).map((o) => o.textContent);
    expect(options).toEqual(['VIC']); // not ME (author), BOSS (owner) or DEV (already shared)
  });
});
