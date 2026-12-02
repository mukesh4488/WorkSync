import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { InvitationPreview, PublicUser } from '@worksync/shared';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { UserContext } from '@/features/auth/user-context';
import { InvitePage } from './invite-page';

const user: PublicUser = {
  id: 'u1',
  email: 'nina@example.com',
  name: 'Nina',
  avatarUrl: null,
  timezone: 'UTC',
  createdAt: new Date().toISOString(),
};

function renderInvite(preview: InvitationPreview | undefined) {
  const token = 'tok_' + 'x'.repeat(40);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  if (preview) {
    queryClient.setQueryData(['invitation-preview', token], preview);
  } else {
    // Simulate the server answering "invalid or expired".
    void queryClient.prefetchQuery({
      queryKey: ['invitation-preview', token],
      queryFn: () => Promise.reject(new Error('404')),
    });
  }
  const router = createMemoryRouter([{ path: '/invite/:token', element: <InvitePage /> }], {
    initialEntries: [`/invite/${token}`],
  });
  render(
    <QueryClientProvider client={queryClient}>
      <UserContext.Provider value={user}>
        <RouterProvider router={router} />
      </UserContext.Provider>
    </QueryClientProvider>,
  );
}

const base: InvitationPreview = {
  organizationName: 'Acme Corp',
  role: 'DEVELOPER',
  invitedEmail: 'nina@example.com',
  invitedByName: 'Olivia',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  emailMatches: true,
};

describe('InvitePage', () => {
  it('lets the invited person accept when the email matches', async () => {
    renderInvite(base);
    expect(await screen.findByText('Join Acme Corp')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /accept invitation/i })).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('blocks accepting and explains why when signed in with a different email', async () => {
    renderInvite({ ...base, emailMatches: false, invitedEmail: 'someone.else@example.com' });
    expect(await screen.findByRole('alert')).toHaveTextContent('someone.else@example.com');
    expect(screen.getByRole('button', { name: /accept invitation/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /decline/i })).toBeDisabled();
  });

  it('shows a neutral message for invalid or expired links', async () => {
    renderInvite(undefined);
    expect(await screen.findByText('Invitation not available')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /accept/i })).not.toBeInTheDocument();
  });
});
