import {
  roleHasPermission,
  type OrganizationRole,
  type OrganizationSummary,
  type Permission,
} from '@worksync/shared';
import { createContext, useContext } from 'react';

export interface OrgContextValue {
  org: OrganizationSummary;
  role: OrganizationRole;
  /** URL prefix for this organization's pages, e.g. "/o/acme-corp". */
  basePath: string;
  /**
   * Hides buttons the user cannot use. This is for convenience ONLY: the server
   * checks permissions again on every request, so this is never the security boundary.
   */
  can: (permission: Permission) => boolean;
}

export const OrgContext = createContext<OrgContextValue | null>(null);

export function buildOrgContext(org: OrganizationSummary): OrgContextValue {
  return {
    org,
    role: org.role,
    basePath: `/o/${org.slug}`,
    can: (permission) => roleHasPermission(org.role, permission),
  };
}

/** For pages inside /o/:orgSlug. */
export function useOrg(): OrgContextValue {
  const value = useContext(OrgContext);
  if (!value) throw new Error('useOrg must be used inside <OrgLayout>');
  return value;
}

/** For shared components (sidebar, settings) that also work without an organization. */
export function useOptionalOrg(): OrgContextValue | null {
  return useContext(OrgContext);
}
