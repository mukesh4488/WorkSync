import type { CommentDto } from '@worksync/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CommentItem } from './task-sheet';

vi.mock('@/features/auth/use-auth', () => ({
  useUser: () => ({ id: 'u1', name: 'Mia Member', email: 'mia@example.com' }),
}));
vi.mock('./use-projects', () => ({
  useLabels: vi.fn(),
  useProject: vi.fn(),
  useTask: vi.fn(),
  useTaskComments: vi.fn(),
  useTaskHistory: vi.fn(),
  useTasks: vi.fn(),
  useTaskMutations: () => ({
    editComment: { mutate: vi.fn(), isPending: false },
    deleteComment: { mutate: vi.fn(), isPending: false },
  }),
}));

const comment = (over: Partial<CommentDto> = {}): CommentDto => ({
  id: 'c1',
  taskId: 't1',
  body: 'Moved to review automatically',
  author: null,
  automated: true,
  workflowId: 'w1',
  createdAt: new Date().toISOString(),
  editedAt: null,
  ...over,
});

function show(c: CommentDto, canModerate = false) {
  render(
    <ul>
      <CommentItem comment={c} orgId="o1" taskId="t1" canWrite canModerate={canModerate} />
    </ul>,
  );
}

describe('CommentItem with an automatic comment', () => {
  it('shows "Workflow automation" and the gear mark when there is no author', () => {
    show(comment());
    expect(screen.getByText('Workflow automation')).toBeInTheDocument();
    expect(screen.getByText('⚙')).toBeInTheDocument();
    expect(screen.getByText('Moved to review automatically')).toBeInTheDocument();
  });

  it('offers no Edit button to anyone, because nobody wrote it', () => {
    show(comment(), true);
    expect(screen.queryByRole('button', { name: /edit/i })).toBeNull();
  });

  it('lets a moderator remove it', () => {
    show(comment(), true);
    expect(screen.getByRole('button', { name: /delete/i })).toBeInTheDocument();
  });

  it('gives a plain member no buttons at all on it', () => {
    show(comment(), false);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows a person’s own comment with their name, initials and an Edit button', () => {
    show(
      comment({
        author: { id: 'u1', name: 'Mia Member' } as CommentDto['author'],
        automated: false,
        workflowId: null,
      }),
    );
    expect(screen.getByText('Mia Member')).toBeInTheDocument();
    expect(screen.queryByText('Workflow automation')).toBeNull();
    expect(screen.queryByText('⚙')).toBeNull();
    expect(screen.getByRole('button', { name: /edit/i })).toBeInTheDocument();
  });
});
