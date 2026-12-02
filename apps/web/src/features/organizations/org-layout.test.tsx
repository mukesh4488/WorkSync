import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { Permission, type OrganizationSummary } from '@worksync/shared';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { buildOrgContext, useOrg } from './org-context';
import { OrgLayout } from './org-layout';
import { orgKeys } from './use-organizations';

const acme: OrganizationSummary = {
  id: '1',
  name: 'Acme Corp',
  slug: 'acme-corp',
  role: 'VIEWER',
  createdAt: new Date().toISOString(),
};

function Page() {
  const { org, role, can } = useOrg();
  return (
    <p>
      {org.name} / {role} / manage={String(can(Permission.MEMBER_MANAGE))} / read=
      {String(can(Permission.CONTENT_READ))}
    </p>
  );
}

function renderAt(path: string, orgs: OrganizationSummary[]) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(orgKeys.all, orgs);
  const router = createMemoryRouter(
    [
      {
        path: '/o/:orgSlug',
        element: <OrgLayout />,
        children: [{ path: 'dashboard', element: <Page /> }],
      },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('OrgLayout', () => {
  it('opens an organization the user belongs to and provides their role', async () => {
    renderAt('/o/acme-corp/dashboard', [acme]);
    expect(await screen.findByText(/Acme Corp \/ VIEWER/)).toBeInTheDocument();
  });

  it('only offers permissions the role has (this is for hiding buttons, not security)', async () => {
    renderAt('/o/acme-corp/dashboard', [acme]);
    expect(await screen.findByText(/manage=false/)).toBeInTheDocument();
    expect(screen.getByText(/read=true/)).toBeInTheDocument();
  });

  it('shows "not found" for an address that is not one of the user’s organizations', async () => {
    renderAt('/o/globex/dashboard', [acme]);
    expect(await screen.findByText('Organization not found')).toBeInTheDocument();
    expect(screen.queryByText(/Acme Corp/)).not.toBeInTheDocument();
  });
});

describe('buildOrgContext', () => {
  it('derives the URL prefix and permission check from the organization', () => {
    const ctx = buildOrgContext({ ...acme, role: 'ADMIN' });
    expect(ctx.basePath).toBe('/o/acme-corp');
    expect(ctx.can(Permission.MEMBER_MANAGE)).toBe(true);
    expect(ctx.can(Permission.ORG_DELETE)).toBe(false);
  });
});
