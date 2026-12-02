import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type {
  MemberDto,
  OrganizationRole,
  OrganizationSummary,
  PublicUser,
} from '@worksync/shared';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { UserContext } from '@/features/auth/user-context';
import { MembersPage } from './members-page';
import { buildOrgContext, OrgContext } from './org-context';
import { orgKeys } from './use-organizations';

const iso = new Date().toISOString();
const person = (id: string, name: string, role: OrganizationRole): MemberDto => ({
  userId: id,
  name,
  email: `${name.toLowerCase()}@example.com`,
  avatarUrl: null,
  role,
  joinedAt: iso,
});

const members = [
  person('u-owner', 'Olivia', 'OWNER'),
  person('u-admin', 'Adam', 'ADMIN'),
  person('u-admin2', 'Adrian', 'ADMIN'),
  person('u-dev', 'Dev', 'DEVELOPER'),
  person('u-viewer', 'Vera', 'VIEWER'),
];

function renderAs(myUserId: string, myRole: OrganizationRole) {
  const org: OrganizationSummary = {
    id: 'org-1',
    name: 'Acme Corp',
    slug: 'acme-corp',
    role: myRole,
    createdAt: iso,
  };
  const me = members.find((m) => m.userId === myUserId)!;
  const user: PublicUser = {
    id: me.userId,
    email: me.email,
    name: me.name,
    avatarUrl: null,
    timezone: 'UTC',
    createdAt: iso,
  };
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(orgKeys.members(org.id), members);
  queryClient.setQueryData(orgKeys.invitations(org.id), []);
  render(
    <QueryClientProvider client={queryClient}>
      <UserContext.Provider value={user}>
        <OrgContext.Provider value={buildOrgContext(org)}>
          <MemoryRouter>
            <MembersPage />
          </MemoryRouter>
        </OrgContext.Provider>
      </UserContext.Provider>
    </QueryClientProvider>,
  );
}

describe('MembersPage permissions in the UI', () => {
  it('lets the Owner invite and change roles of everyone below them', () => {
    renderAs('u-owner', 'OWNER');
    expect(screen.getByText('Invite someone')).toBeInTheDocument();
    for (const name of ['Adam', 'Adrian', 'Dev', 'Vera']) {
      expect(screen.getByLabelText(`Role of ${name}`)).toBeInTheDocument();
    }
    expect(screen.queryByLabelText('Role of Olivia')).not.toBeInTheDocument(); // not for yourself
    expect(screen.getByLabelText('Remove Dev')).toBeInTheDocument();
  });

  it('stops an Admin editing the Owner or another Admin', () => {
    renderAs('u-admin', 'ADMIN');
    expect(screen.getByText('Invite someone')).toBeInTheDocument();
    expect(screen.queryByLabelText('Role of Olivia')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Role of Adrian')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Remove Adrian')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Role of Dev')).toBeInTheDocument();
  });

  it('shows a read-only list to a Developer: no invite form, no role or remove controls', () => {
    renderAs('u-dev', 'DEVELOPER');
    expect(screen.queryByText('Invite someone')).not.toBeInTheDocument();
    expect(screen.queryByText('Pending invitations')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Role of /)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Remove /)).not.toBeInTheDocument();
    expect(screen.getByText(/Only Owners and Admins can change roles/)).toBeInTheDocument();
    expect(screen.getByText('Olivia')).toBeInTheDocument(); // can still see who is in the team
  });
});
