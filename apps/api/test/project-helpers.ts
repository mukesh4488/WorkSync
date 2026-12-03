import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { addMember, createOrg, newUser, TestUser } from './org-helpers';

export const API = '/api/v1';

export function isoDay(offsetDays = 0): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

/**
 * One organization with a member of every role, plus an unrelated "outsider" who owns a second
 * organization (with its own project and task). Built once per test file; tests then only
 * clear the project/task tables, which keeps the suite fast.
 */
export async function buildWorld(app: INestApplication) {
  const prisma = app.get(PrismaService);
  const owner = await newUser(app, 'olivia');
  const admin = await newUser(app, 'adam');
  const pm = await newUser(app, 'priya');
  const dev = await newUser(app, 'dev');
  const member = await newUser(app, 'mia');
  const viewer = await newUser(app, 'vera');
  const outsider = await newUser(app, 'olga');

  const org = await createOrg(owner, 'Acme Corp');
  await addMember(app, org.id, admin, 'ADMIN');
  await addMember(app, org.id, pm, 'PROJECT_MANAGER');
  await addMember(app, org.id, dev, 'DEVELOPER');
  await addMember(app, org.id, member, 'MEMBER');
  await addMember(app, org.id, viewer, 'VIEWER');
  const workspace = await prisma.workspace.findFirstOrThrow({ where: { organizationId: org.id } });

  const otherOrg = await createOrg(outsider, 'Globex');
  const otherWorkspace = await prisma.workspace.findFirstOrThrow({
    where: { organizationId: otherOrg.id },
  });

  return {
    owner,
    admin,
    pm,
    dev,
    member,
    viewer,
    outsider,
    org,
    workspace,
    otherOrg,
    otherWorkspace,
  };
}
export type World = Awaited<ReturnType<typeof buildWorld>>;

/** Clears projects (and, through cascades, tasks, labels, comments, history, activity) between tests. */
export async function resetProjectData(app: INestApplication): Promise<void> {
  await app.get(PrismaService).$executeRawUnsafe('TRUNCATE TABLE projects, audit_logs CASCADE');
}

export async function mkProject(
  user: TestUser,
  orgId: string,
  workspaceId: string,
  name = 'Platform Team',
  extra: Record<string, unknown> = {},
) {
  const res = await user.b
    .post(`${API}/organizations/${orgId}/projects`)
    .send({ workspaceId, name, ...extra });
  if (res.status !== 201)
    throw new Error(`mkProject failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.project as { id: string; key: string; name: string };
}

export async function mkTask(
  user: TestUser,
  orgId: string,
  projectId: string,
  body: Record<string, unknown> = {},
) {
  const res = await user.b
    .post(`${API}/organizations/${orgId}/projects/${projectId}/tasks`)
    .send({ title: 'Write the thing', ...body });
  if (res.status !== 201)
    throw new Error(`mkTask failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.task as {
    id: string;
    key: string;
    number: number;
    status: string;
    priority: string;
    position: number;
  };
}

export async function mkLabel(
  user: TestUser,
  orgId: string,
  projectId: string,
  name = 'bug',
  color = '#ef4444',
) {
  const res = await user.b
    .post(`${API}/organizations/${orgId}/projects/${projectId}/labels`)
    .send({ name, color });
  if (res.status !== 201)
    throw new Error(`mkLabel failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.label as { id: string; name: string };
}

/** The ids of tasks in one board column, in display order. */
export async function columnOrder(
  user: TestUser,
  orgId: string,
  projectId: string,
  status: string,
): Promise<string[]> {
  const res = await user.b.get(
    `${API}/organizations/${orgId}/projects/${projectId}/tasks?status=${status}&limit=200`,
  );
  return res.body.items.map((t: { id: string }) => t.id);
}
