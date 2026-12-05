import { expect, test } from '@playwright/test';
import { createOrg, createProject, createTask, signUp } from '../support/seed';

test('analytics numbers match the real tasks, and AI is clearly off while measured risks still work', async ({
  browser,
}) => {
  const ctx = await browser.newContext();
  const me = await signUp(ctx, 'analyst');
  const org = await createOrg(me, 'Insights');
  const project = await createProject(me, org, 'Roadmap');
  for (const title of ['One', 'Two', 'Three']) await createTask(me, org, project.id, title);
  const overdue = await createTask(me, org, project.id, 'Late');
  await me.api.patch(`/organizations/${org.id}/tasks/${overdue.id}`, { dueDate: '2020-01-01' });

  const page = await ctx.newPage();
  await page.goto(`/o/${org.slug}/analytics`);
  const total = page
    .getByRole('region', { name: 'Task summary' })
    .getByText('Total tasks', { exact: true });
  await expect(total).toBeVisible();
  await expect(total.locator('xpath=following-sibling::*[1]')).toHaveText('4');
  await expect(
    page
      .getByRole('region', { name: 'Task summary' })
      .getByText('Overdue', { exact: true })
      .locator('xpath=following-sibling::*[1]'),
  ).toHaveText('1');

  // project overview: AI is off, the measured risk is still found
  await page.goto(`/o/${org.slug}/projects/${project.id}/overview`);
  await expect(page.getByText(/AI is not set up on this server/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Check risks' }).click();
  const list = page.getByRole('list', { name: 'Measured risks' });
  await expect(list.getByText('Overdue tasks')).toBeVisible();
  const overdueItem = list.getByRole('listitem').filter({ hasText: 'Overdue tasks' });
  await expect(overdueItem).toContainText('For example: ' + overdue.key);
  await expect(page.getByRole('region', { name: 'AI explanation' })).toContainText(
    'AI is not set up',
  );
});
