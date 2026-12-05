import { expect, test } from '@playwright/test';
import { createOrg, createProject, createTask, defaultWorkspaceId, signUp } from '../support/seed';

const today = () => new Date().toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

test('a sprint is started and completed in the browser, and the server keeps its history', async ({
  browser,
}) => {
  const ctx = await browser.newContext();
  const me = await signUp(ctx, 'scrum');
  const org = await createOrg(me, 'Sprint');
  const project = await createProject(me, org, 'Delivery');
  const done = await createTask(me, org, project.id, 'Already finished work');
  await me.api.patch(`/organizations/${org.id}/tasks/${done.id}`, { status: 'COMPLETED' });
  const { sprint } = await me.api.post<{ sprint: { id: string } }>(
    `/organizations/${org.id}/sprints`,
    {
      workspaceId: await defaultWorkspaceId(me, org),
      name: 'Sprint One',
      startDate: today(),
      endDate: inDays(7),
    },
  );
  await me.api.post(`/organizations/${org.id}/sprints/${sprint.id}/tasks`, { taskIds: [done.id] });

  const page = await ctx.newPage();
  await page.goto(`/o/${org.slug}/sprints/${sprint.id}`);
  await expect(page.getByRole('heading', { name: 'Sprint One' })).toBeVisible();
  await expect(page.getByText('Already finished work').first()).toBeVisible();

  await page.getByRole('button', { name: 'Start sprint' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Start sprint' }).click();
  await expect(page.getByRole('button', { name: 'Complete sprint' })).toBeVisible();

  await page.getByRole('button', { name: 'Complete sprint' }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /complete sprint/i })
    .click();
  await expect(page.getByRole('button', { name: 'Complete sprint' })).toHaveCount(0);

  // what the page shows is what the server holds
  const { sprint: after } = await me.api.get<{ sprint: { status: string } }>(
    `/organizations/${org.id}/sprints/${sprint.id}`,
  );
  expect(after.status).toBe('COMPLETED');
});
