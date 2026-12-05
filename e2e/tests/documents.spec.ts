import { expect, test } from '@playwright/test';
import { addMember, createDocument, createOrg, signUp } from '../support/seed';

test('two people edit one document at the same time and see each other, and it is saved', async ({
  browser,
}) => {
  const aCtx = await browser.newContext();
  const bCtx = await browser.newContext();
  const a = await signUp(aCtx, 'writer');
  const b = await signUp(bCtx, 'reviewer');
  const org = await createOrg(a, 'Docs');
  await addMember(a, org, b, 'MEMBER');
  const doc = await createDocument(a, org, 'Launch notes');

  const pageA = await aCtx.newPage();
  const pageB = await bCtx.newPage();
  await pageA.goto(`/o/${org.slug}/documents/${doc.id}`);
  await pageB.goto(`/o/${org.slug}/documents/${doc.id}`);
  const editorA = pageA.locator('.ProseMirror');
  const editorB = pageB.locator('.ProseMirror');
  await expect(editorA).toBeEditable();
  await expect(editorB).toBeEditable();

  await editorA.click();
  await pageA.keyboard.type('Hello from the writer.');
  await expect(editorB).toContainText('Hello from the writer.');

  await editorB.click();
  await pageB.keyboard.press('Control+End');
  await pageB.keyboard.type(' And the reviewer replies.');
  await expect(editorA).toContainText('And the reviewer replies.');

  // both edits survive: a fresh page for a third visit loads them from the server
  await expect(async () => {
    const fresh = await aCtx.newPage();
    await fresh.goto(`/o/${org.slug}/documents/${doc.id}`);
    // (the editor also shows each person's name beside their cursor, so check each sentence)
    const editor = fresh.locator('.ProseMirror');
    await expect(editor).toContainText('Hello from the writer.', { timeout: 3_000 });
    await expect(editor).toContainText('And the reviewer replies.', { timeout: 3_000 });
    await fresh.close();
  }).toPass({ timeout: 20_000 });
});

test('a restricted document is closed to a member who was not given access, in the page and on the server', async ({
  browser,
}) => {
  const aCtx = await browser.newContext();
  const bCtx = await browser.newContext();
  const a = await signUp(aCtx, 'author');
  const b = await signUp(bCtx, 'outsider');
  const org = await createOrg(a, 'Docs');
  await addMember(a, org, b, 'MEMBER');
  const doc = await createDocument(a, org, 'Confidential salary plan');
  await a.api.request.put(`/api/v1/organizations/${org.id}/documents/${doc.id}/restricted`, {
    headers: { 'X-Requested-With': 'worksync' },
    data: { restricted: true },
  });

  const page = await bCtx.newPage();
  await page.goto(`/o/${org.slug}/documents/${doc.id}`);
  await expect(page.getByText('Confidential salary plan')).toHaveCount(0);
  await expect(page.locator('.ProseMirror')).toHaveCount(0);
  expect(
    (await b.api.request.get(`/api/v1/organizations/${org.id}/documents/${doc.id}`)).status(),
  ).toBe(404);
});
