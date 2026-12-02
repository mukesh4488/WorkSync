import type { INestApplication } from '@nestjs/common';
import type { OrganizationRole } from '@worksync/shared';
import { PrismaService } from '../src/prisma/prisma.service';
import { Browser, browser, registerUser, STRONG_PASSWORD } from './helpers';

export interface TestUser {
  b: Browser;
  id: string;
  email: string;
  name: string;
}

export async function newUser(app: INestApplication, label: string): Promise<TestUser> {
  const b = browser(app);
  const email = `${label}@example.com`;
  const user = await registerUser(b, email, label[0]!.toUpperCase() + label.slice(1));
  return { b, id: user.id, email, name: user.name };
}

/** Creates an organization through the real API; the caller becomes its Owner. */
export async function createOrg(owner: TestUser, name = 'Acme Corp') {
  const res = await owner.b.post('/api/v1/organizations').send({ name });
  if (res.status !== 201)
    throw new Error(`createOrg failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.organization as { id: string; name: string; slug: string; role: string };
}

/** Adds a member directly in the database (fast test setup). */
export async function addMember(
  app: INestApplication,
  orgId: string,
  user: TestUser,
  role: OrganizationRole,
): Promise<void> {
  await app
    .get(PrismaService)
    .organizationMember.create({ data: { organizationId: orgId, userId: user.id, role } });
}

export { STRONG_PASSWORD };
