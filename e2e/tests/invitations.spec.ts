import { expect, test } from '@playwright/test';
import { createOrg, signUp } from '../support/seed';

test('an owner invites someone by link, the invitee accepts it, and the link works only once', async ({
  browser,
}) => {
  const ownerCtx = await browser.newContext();
  const inviteeCtx = await browser.newContext();
  const owner = await signUp(ownerCtx, 'owner');
  const invitee = await signUp(inviteeCtx, 'invitee');
  const org = await createOrg(owner, 'Invite');

  const ownerPage = await ownerCtx.newPage();
  await ownerPage.goto(`/o/${org.slug}/settings/members`);
  await ownerPage.getByLabel('Email address').fill(invitee.email);
  await ownerPage.getByRole('button', { name: 'Create invitation' }).click();
  const link = await ownerPage.getByLabel('Invitation link').inputValue();
  expect(link).toMatch(/\/invite\/.{40,}/);

  // the invitee opens the link while signed in with the invited e-mail address
  const inviteePage = await inviteeCtx.newPage();
  await inviteePage.goto(link);
  await inviteePage.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(inviteePage).toHaveURL(new RegExp(`/o/${org.slug}/`));

  // the owner now sees the new member, and the secret link is gone from the page
  await ownerPage.reload();
  await expect(ownerPage.getByText(invitee.name)).toBeVisible();
  await expect(ownerPage.getByLabel('Invitation link')).toHaveCount(0);

  // the same link cannot be used a second time
  const reuse = await inviteeCtx.request.post('/api/v1/invitations/accept', {
    headers: { 'X-Requested-With': 'worksync' },
    data: { token: link.split('/invite/')[1] },
  });
  expect(reuse.status()).toBe(404);
});

test('a link meant for another e-mail address cannot be accepted by someone else', async ({
  browser,
}) => {
  const ownerCtx = await browser.newContext();
  const intendedCtx = await browser.newContext();
  const strangerCtx = await browser.newContext();
  const owner = await signUp(ownerCtx, 'owner');
  const intended = await signUp(intendedCtx, 'intended');
  await signUp(strangerCtx, 'stranger');
  const org = await createOrg(owner, 'Invite');

  const { invitation } = await owner.api.post<{ invitation: { token: string } }>(
    `/organizations/${org.id}/invitations`,
    { email: intended.email, role: 'MEMBER' },
  );
  const page = await strangerCtx.newPage();
  await page.goto(`/invite/${invitation.token}`);
  await expect(page.getByRole('button', { name: 'Accept invitation' })).toHaveCount(0);
  const attempt = await strangerCtx.request.post('/api/v1/invitations/accept', {
    headers: { 'X-Requested-With': 'worksync' },
    data: { token: invitation.token },
  });
  expect(attempt.status()).toBe(403);
});
