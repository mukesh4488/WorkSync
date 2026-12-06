import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const PASSWORD = 'Str0ngPassword!';
const CSRF = { 'X-Requested-With': 'worksync' };
const run = Date.now().toString(36);

/** Records everything that would show a broken deployment: console errors, uncaught errors, CSP violations, failed requests. */
function watch(page: Page, problems: string[]) {
  page.on('console', (m) => {
    // the browser logs every 401 as a console error; the 401s themselves are checked below by address
    if (m.type() === 'error' && !/status of 401/.test(m.text()))
      problems.push(`console: ${m.text()}`);
  });
  page.on('response', (r) => {
    // signed out, the app asks "who am I" and tries to refresh once; any other 401 is a real problem
    if (r.status() === 401 && !/\/api\/v1\/auth\/(me|refresh)$/.test(new URL(r.url()).pathname))
      problems.push(`unexpected 401: ${r.url()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => {
    const reason = r.failure()?.errorText ?? '';
    // closing a page aborts its open connections; that is not a failure
    if (!/ABORTED|abort/i.test(reason)) problems.push(`requestfailed: ${r.url()} ${reason}`);
  });
}
async function cspViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
}
async function api(
  context: BrowserContext,
  method: 'get' | 'post' | 'put',
  path: string,
  data?: unknown,
) {
  const res = await context.request[method](`/api/v1${path}`, { headers: CSRF, data });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${path} -> ${res.status()} ${JSON.stringify(body)}`).toBe(true);
  return body;
}
async function register(context: BrowserContext, label: string) {
  const email = `${label}-${run}@example.com`;
  const body = await api(context, 'post', '/auth/register', {
    name: `${label} Tester`,
    email,
    password: PASSWORD,
  });
  return { id: body.user.id as string, email };
}

test('the deployed stack: a full journey in real browsers, with real storage, workers and live documents', async ({
  browser,
}) => {
  const problems: string[] = [];
  const managerCtx = await browser.newContext();
  await managerCtx.addInitScript(() => {
    (window as unknown as { __csp: string[] }).__csp = [];
    document.addEventListener('securitypolicyviolation', (e) =>
      (window as unknown as { __csp: string[] }).__csp.push(
        `${e.violatedDirective} ${e.blockedURI}`,
      ),
    );
  });
  const page = await managerCtx.newPage();
  watch(page, problems);

  // --- 1. the app shell loads over https, an unknown route gets the app, protected pages close
  const root = await page.goto('/');
  expect(root?.status()).toBe(200);
  expect(page.url()).toMatch(/^https:/);
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/login\?next=/);

  // --- 2. register in the browser, create an organization and a project through the UI
  await page
    .getByRole('link', { name: /create (an )?account|sign up|register/i })
    .first()
    .click();
  await page.getByLabel('Full name').fill('Manager Tester');
  await page.getByLabel('Work email').fill(`manager-${run}@example.com`);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/organizations\/new/);
  await page.getByLabel('Organization name').fill(`Deployed ${run}`);
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page).toHaveURL(/\/o\/[^/]+\/dashboard/);
  const slug = page.url().match(/\/o\/([^/]+)\//)![1]!;

  // cookies: HttpOnly + Secure, as production requires
  const cookies = await managerCtx.cookies();
  const session = cookies.filter((c) => c.name.startsWith('ws_'));
  expect(session.length).toBeGreaterThanOrEqual(2);
  for (const c of session) {
    expect(c.httpOnly, `${c.name} httpOnly`).toBe(true);
    expect(c.secure, `${c.name} secure`).toBe(true);
  }

  await page.goto(`/o/${slug}/projects`);
  await page
    .getByRole('button', { name: /new project/i })
    .first()
    .click();
  await page.getByLabel('Name', { exact: true }).fill('Deployed Project');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/projects\/[^/]+/);
  const projectId = page.url().match(/\/projects\/([^/?#]+)/)![1]!;

  // --- 3. a second person joins (invitation) and is automated work is assigned to them
  const devCtx = await browser.newContext();
  const dev = await register(devCtx, 'developer');
  const orgs = await api(managerCtx, 'get', '/organizations');
  const org = (orgs.organizations as { id: string; slug: string }[]).find((o) => o.slug === slug)!;
  const inv = await api(managerCtx, 'post', `/organizations/${org.id}/invitations`, {
    email: dev.email,
    role: 'DEVELOPER',
  });
  await api(devCtx, 'post', '/invitations/accept', { token: inv.invitation.token });
  const ws = await api(managerCtx, 'get', `/organizations/${org.id}/workspaces`);
  const workspaceId = ws.workspaces[0].id as string;
  await api(managerCtx, 'post', `/organizations/${org.id}/workflows`, {
    workspaceId,
    enabled: true,
    conditions: [],
    name: 'Give new work to the developer',
    trigger: { type: 'task.created' },
    actions: [{ type: 'task.assign', userId: dev.id }],
  });

  const devPage = await devCtx.newPage();
  watch(devPage, problems);
  await devPage.goto(`/o/${slug}/projects/${projectId}/board`);
  await expect(devPage.getByRole('button', { name: 'Notifications' })).toBeVisible();

  // --- 4. the manager creates a task in the browser
  await page.goto(`/o/${slug}/projects/${projectId}/board`);
  await page.getByRole('button', { name: 'New task' }).first().click();
  await page.getByLabel('Title').fill('Ship the deployment');
  await page.getByRole('button', { name: 'Create task' }).click();
  const sheet = page.getByRole('dialog', { name: 'Ship the deployment' });
  await expect(sheet).toBeVisible();

  // live update over Socket.IO: the developer's board shows the task without a reload
  await expect(devPage.getByText('Ship the deployment').first()).toBeVisible();
  // queue -> worker -> workflow -> assignment -> notification, live
  await expect(devPage.getByRole('button', { name: 'Notifications, 1 unread' })).toBeVisible({
    timeout: 40_000,
  });

  // --- 5. a real file attachment: stored in MinIO, read back byte for byte
  const content = Buffer.from(`WorkSync deployed-stack attachment ${run}\n`.repeat(200));
  await sheet
    .getByLabel('Choose files to attach')
    .setInputFiles({ name: 'release-notes.txt', mimeType: 'text/plain', buffer: content });
  await expect(sheet.getByText('release-notes.txt')).toBeVisible({ timeout: 20_000 });
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    sheet.getByRole('button', { name: 'release-notes.txt', exact: true }).click(),
  ]);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  expect(Buffer.concat(chunks).equals(content)).toBe(true);
  // and it survives a reload (it is on the server, not in the page)
  await page.reload();
  await expect(
    page.getByRole('dialog', { name: 'Ship the deployment' }).getByText('release-notes.txt'),
  ).toBeVisible();

  // --- 6. two browsers edit one document through /collab (WebSocket) and it is saved
  const doc = await api(managerCtx, 'post', `/organizations/${org.id}/documents`, {
    workspaceId,
    title: 'Deployed notes',
  });
  const pageA = page;
  await pageA.goto(`/o/${slug}/documents/${doc.document.id}`);
  await devPage.goto(`/o/${slug}/documents/${doc.document.id}`);
  const editorA = pageA.locator('.ProseMirror');
  const editorB = devPage.locator('.ProseMirror');
  await expect(editorA).toBeEditable();
  await expect(editorB).toBeEditable();
  await editorA.click();
  await pageA.keyboard.type('Hello from the manager.');
  await expect(editorB).toContainText('Hello from the manager.');
  await editorB.click();
  await devPage.keyboard.press('Control+End');
  await devPage.keyboard.type(' And the developer replies.');
  await expect(editorA).toContainText('And the developer replies.');
  await expect(async () => {
    const fresh = await managerCtx.newPage();
    await fresh.goto(`/o/${slug}/documents/${doc.document.id}`);
    await expect(fresh.locator('.ProseMirror')).toContainText('And the developer replies.', {
      timeout: 3_000,
    });
    await fresh.close();
  }).toPass({ timeout: 25_000 });

  // --- 7. nothing in the deployment broke the page
  expect(await cspViolations(page)).toEqual([]);
  expect(await cspViolations(devPage)).toEqual([]);
  expect(problems).toEqual([]);
});
