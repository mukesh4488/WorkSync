import { expect, test } from '@playwright/test';
import { addMember, createOrg, createProject, createWorkflow, signUp } from '../support/seed';

test('creating a task in the browser runs an automation that assigns it, and the assignee is notified live', async ({
  browser,
}) => {
  const managerCtx = await browser.newContext();
  const devCtx = await browser.newContext();
  const manager = await signUp(managerCtx, 'manager');
  const dev = await signUp(devCtx, 'developer');
  const org = await createOrg(manager, 'Automation');
  await addMember(manager, org, dev, 'DEVELOPER');
  const project = await createProject(manager, org, 'Platform');
  const workflow = await createWorkflow(manager, org, {
    name: 'Give new work to the developer',
    trigger: { type: 'task.created' },
    actions: [{ type: 'task.assign', userId: dev.id }],
  });

  // the developer is already looking at their dashboard
  const devPage = await devCtx.newPage();
  await devPage.goto(`/o/${org.slug}/dashboard`);
  await expect(devPage.getByRole('button', { name: 'Notifications' })).toBeVisible();

  // the manager creates a task in the browser
  const page = await managerCtx.newPage();
  await page.goto(`/o/${org.slug}/projects/${project.id}/board`);
  await page.getByRole('button', { name: 'New task' }).first().click();
  await page.getByLabel('Title').fill('Fix the login timeout');
  await page.getByRole('button', { name: 'Create task' }).click();
  await expect(page.getByRole('dialog', { name: 'Fix the login timeout' })).toBeVisible();

  // queue → worker → workflow → assignment → notification, then shown without a reload
  await expect(devPage.getByRole('button', { name: 'Notifications, 1 unread' })).toBeVisible({
    timeout: 25_000,
  });

  // the run is in the history
  await page.goto(`/o/${org.slug}/automations/${workflow.id}/history`);
  await expect(page.getByText(/succeeded/i).first()).toBeVisible();

  // the developer opens the notification and lands on the task
  await devPage.getByRole('button', { name: 'Notifications, 1 unread' }).click();
  await devPage
    .getByRole('link', { name: /Fix the login timeout|assigned/i })
    .first()
    .click();
  await expect(devPage).toHaveURL(/task=/);
  await expect(devPage.getByRole('dialog', { name: 'Fix the login timeout' })).toBeVisible();
});
