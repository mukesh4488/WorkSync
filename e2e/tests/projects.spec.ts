import { expect, test } from '@playwright/test';
import { addMember, createOrg, createProject, createTask, signUp } from '../support/seed';

test('a member creates a task on the board, comments, moves it, and a viewer can only read', async ({
  browser,
}) => {
  const ownerCtx = await browser.newContext();
  const viewerCtx = await browser.newContext();
  const owner = await signUp(ownerCtx, 'owner');
  const viewer = await signUp(viewerCtx, 'viewer');
  const org = await createOrg(owner, 'Board');
  await addMember(owner, org, viewer, 'VIEWER');
  const project = await createProject(owner, org, 'Website');

  const page = await ownerCtx.newPage();
  await page.goto(`/o/${org.slug}/projects/${project.id}/board`);

  await page.getByRole('button', { name: 'New task' }).first().click();
  await page.getByLabel('Title').fill('Write the launch plan');
  await page.getByRole('button', { name: 'Create task' }).click();
  // creating a task opens it right away
  await expect(page).toHaveURL(/[?&]task=/);
  await expect(page.getByRole('dialog', { name: 'Write the launch plan' })).toBeVisible();

  // comment on it and move it to In Progress
  await page.getByLabel('New comment').fill('First comment from the browser test');
  await page.getByLabel('New comment').press('Control+Enter');
  await expect(page.getByText('First comment from the browser test')).toBeVisible();
  const sheet = page.getByRole('dialog', { name: 'Write the launch plan' });
  await sheet.getByRole('combobox', { name: 'Status' }).click();
  await page.getByRole('option', { name: 'In Progress' }).click();
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(page).not.toHaveURL(/[?&]task=/);
  await expect(sheet).toBeHidden();
  await expect(
    page.getByRole('region', { name: 'In Progress column' }).getByText('Write the launch plan'),
  ).toBeVisible();

  // it is saved on the server, not just on screen
  await page.reload();
  await expect(
    page.getByRole('region', { name: 'In Progress column' }).getByText('Write the launch plan'),
  ).toBeVisible();

  // the viewer sees the board, cannot create, and the server refuses a write even if they try
  const viewerPage = await viewerCtx.newPage();
  await viewerPage.goto(`/o/${org.slug}/projects/${project.id}/board`);
  await expect(viewerPage.getByText('Write the launch plan')).toBeVisible();
  await expect(viewerPage.getByRole('button', { name: 'New task' })).toHaveCount(0);
  const denied = await viewer.api.request.post(
    `/api/v1/organizations/${org.id}/projects/${project.id}/tasks`,
    { headers: { 'X-Requested-With': 'worksync' }, data: { title: 'Sneaky' } },
  );
  expect(denied.status()).toBe(403);
});

test('a task link from one organization shows nothing to a member of another', async ({
  browser,
}) => {
  const aCtx = await browser.newContext();
  const bCtx = await browser.newContext();
  const a = await signUp(aCtx, 'alice');
  const b = await signUp(bCtx, 'bob');
  const orgA = await createOrg(a, 'Alpha');
  await createOrg(b, 'Beta');
  const project = await createProject(a, orgA, 'Secret Project Name');
  const task = await createTask(a, orgA, project.id, 'Secret task title');

  const page = await bCtx.newPage();
  await page.goto(`/o/${orgA.slug}/projects/${project.id}/board?task=${task.id}`);
  await expect(page.getByRole('heading', { name: 'Organization not found' })).toBeVisible();
  await expect(page.getByText('Secret Project Name')).toHaveCount(0);
  await expect(page.getByText('Secret task title')).toHaveCount(0);

  // and the API says the same thing for every kind of guess
  for (const path of [
    `/organizations/${orgA.id}/projects`,
    `/organizations/${orgA.id}/projects/${project.id}`,
    `/organizations/${orgA.id}/tasks/${task.id}`,
  ]) {
    expect((await b.api.request.get(`/api/v1${path}`)).status(), path).toBe(404);
  }
});
