import { expect, test } from '@playwright/test';
import { addMember, createChannel, createOrg, signUp } from '../support/seed';

test('a message appears live for the other person, and a private channel is closed to everyone else', async ({
  browser,
}) => {
  const aCtx = await browser.newContext();
  const bCtx = await browser.newContext();
  const cCtx = await browser.newContext();
  const a = await signUp(aCtx, 'anna');
  const b = await signUp(bCtx, 'ben');
  const c = await signUp(cCtx, 'cara');
  const org = await createOrg(a, 'Chat');
  await addMember(a, org, b, 'MEMBER');
  await addMember(a, org, c, 'MEMBER');
  const channel = await createChannel(a, org, 'design-review', 'PRIVATE', [b.id]);

  const pageA = await aCtx.newPage();
  const pageB = await bCtx.newPage();
  await pageA.goto(`/o/${org.slug}/messages/${channel.id}`);
  await pageB.goto(`/o/${org.slug}/messages/${channel.id}`);
  await expect(pageA.getByPlaceholder(/Message #design-review/)).toBeVisible();
  await expect(pageB.getByPlaceholder(/Message #design-review/)).toBeVisible();

  await pageA.getByPlaceholder(/Message #design-review/).fill('Ship it on Friday');
  await pageA.getByRole('button', { name: 'Send message' }).click();
  await expect(pageB.getByText('Ship it on Friday')).toBeVisible(); // no reload

  await pageB.getByPlaceholder(/Message #design-review/).fill('Agreed, Friday works');
  await pageB.getByPlaceholder(/Message #design-review/).press('Enter');
  await expect(pageA.getByText('Agreed, Friday works')).toBeVisible();

  // Cara is in the organization but not in the private channel: nothing is shown or readable
  const pageC = await cCtx.newPage();
  await pageC.goto(`/o/${org.slug}/messages/${channel.id}`);
  await expect(pageC.getByText('Ship it on Friday')).toHaveCount(0);
  await expect(pageC.getByText('design-review')).toHaveCount(0);
  expect(
    (
      await c.api.request.get(`/api/v1/organizations/${org.id}/channels/${channel.id}/messages`)
    ).status(),
  ).toBe(404);
});
