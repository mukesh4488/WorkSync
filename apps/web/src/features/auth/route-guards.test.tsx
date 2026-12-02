import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import type { PublicUser } from '@worksync/shared';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { GuestOnly, RequireAuth } from './route-guards';
import { authKeys, useUser } from './use-auth';

const user: PublicUser = {
  id: '1',
  email: 'ada@example.com',
  name: 'Ada',
  avatarUrl: null,
  timezone: 'UTC',
  createdAt: new Date().toISOString(),
};

function Secret() {
  return <p>Hello {useUser().name}</p>;
}

function setup(initialUser: PublicUser | null, path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(authKeys.me, initialUser);
  const router = createMemoryRouter(
    [
      { element: <GuestOnly />, children: [{ path: '/login', element: <p>Login screen</p> }] },
      { element: <RequireAuth />, children: [{ path: '/dashboard', element: <Secret /> }] },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { queryClient, router };
}

describe('route guards', () => {
  it('shows private pages to a logged-in user', async () => {
    setup(user, '/dashboard');
    expect(await screen.findByText('Hello Ada')).toBeInTheDocument();
  });

  it('sends a logged-out visitor to the login screen, remembering the page', async () => {
    const { router } = setup(null, '/dashboard');
    expect(await screen.findByText('Login screen')).toBeInTheDocument();
    expect(router.state.location.search).toBe('?next=%2Fdashboard');
  });

  it('sends an already logged-in user away from the login screen', async () => {
    setup(user, '/login');
    expect(await screen.findByText('Hello Ada')).toBeInTheDocument();
  });

  it('logs out cleanly: no error is thrown while the page switches to the login screen', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { queryClient } = setup(user, '/dashboard');
    expect(await screen.findByText('Hello Ada')).toBeInTheDocument();

    act(() => {
      queryClient.setQueryData(authKeys.me, null); // what logout / session expiry does
    });

    expect(await screen.findByText('Login screen')).toBeInTheDocument();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
