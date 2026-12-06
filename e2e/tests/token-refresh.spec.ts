import { expect, test, type APIRequestContext, type Route } from '@playwright/test';
import { auditCount, refreshTokens } from '../support/db';
import { createOrg, signUp } from '../support/seed';
import { ACCESS_COOKIE, REFRESH_COOKIE, cookieValue, expireAccessToken } from '../support/session';
import { WEB_URL } from '../support/stack';

test.describe('automatic token refresh', () => {
  test('an expired access token is replaced quietly, once, and the person stays signed in', async ({
    page,
    context,
  }) => {
    const me = await signUp(context, 'refresh');
    const org = await createOrg(me);
    await page.goto(`/o/${org.slug}/dashboard`);
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();

    // The person comes back after the token has expired. The page is closed first (a live page
    // makes background requests of its own, and one of them could refresh the token, or be cut
    // off by the reload below, which is a different situation: see the known-limitation test).
    await page.goto('about:blank');
    const expired = await expireAccessToken(context, me.id);
    const refreshCalls: number[] = [];
    page.on('response', (res) => {
      if (res.url().endsWith('/api/v1/auth/refresh')) refreshCalls.push(res.status());
    });

    await page.goto(`/o/${org.slug}/dashboard`); // several requests start at once, all with the expired token
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/o/${org.slug}/dashboard`));
    expect(refreshCalls).toEqual([200]); // one refresh shared by every waiting request
    const fresh = await cookieValue(context, ACCESS_COOKIE);
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(expired);
    // the new token really works
    expect((await context.request.get('/api/v1/auth/me')).status()).toBe(200);
  });

  test('a change made with an expired token is not lost: refreshed, retried, saved', async ({
    page,
    context,
  }) => {
    const me = await signUp(context, 'retry');
    const org = await createOrg(me);
    await page.goto(`/o/${org.slug}/settings/profile`);
    await expect(page.getByLabel('Full name')).toHaveValue(me.name);

    const refreshed = page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/refresh'));
    await expireAccessToken(context, me.id);
    await page.getByLabel('Full name').fill('Renamed After Expiry');
    await page.getByRole('button', { name: /save/i }).first().click();
    expect((await refreshed).status()).toBe(200);
    await expect(page.getByText('Profile updated')).toBeVisible();

    await page.reload();
    await expect(page.getByLabel('Full name')).toHaveValue('Renamed After Expiry');
  });

  test('a revoked refresh token ends the session: sent to the login page, nothing shown', async ({
    page,
    context,
  }) => {
    const me = await signUp(context, 'revoked');
    const org = await createOrg(me);
    await page.goto(`/o/${org.slug}/dashboard`);
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();

    // keep the refresh cookie, sign out (the server revokes it), then put the old cookie back
    const refreshCookie = (await context.cookies(WEB_URL + '/api/v1/auth')).find(
      (c) => c.name === REFRESH_COOKIE,
    );
    expect(refreshCookie).toBeTruthy();
    await context.request.post('/api/v1/auth/logout', {
      headers: { 'X-Requested-With': 'worksync' },
    });
    await context.addCookies([refreshCookie!]);
    await expireAccessToken(context, me.id);

    await page.reload();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByRole('button', { name: 'Account menu' })).toHaveCount(0);
    expect((await context.request.get('/api/v1/auth/me')).status()).toBe(401);
  });

  // ---- recovery of a refresh whose answer was lost (ADR-035, point 9) -------------------------
  // The page's refresh is really processed by the server, but its answer never reaches the browser.
  // This is made deterministic by sending the page's own request from a SEPARATE client (so the new
  // cookies go to that client, not to the browser) and then dropping or holding the page's request.
  const RECOVERY_STORAGE = 'worksync.refresh-recovery-key';
  const REFRESH_URL = '**/api/v1/auth/refresh';

  /** Makes the server process the page's refresh while the browser never gets the answer. */
  async function processWithoutAnswering(route: Route, elsewhere: APIRequestContext) {
    const sent = await route.request().allHeaders();
    const res = await elsewhere.post('/api/v1/auth/refresh', {
      headers: {
        'X-Requested-With': 'worksync',
        Cookie: sent.cookie ?? '',
        ...(sent['x-refresh-recovery-key']
          ? { 'X-Refresh-Recovery-Key': sent['x-refresh-recovery-key'] }
          : {}),
      },
    });
    return { status: res.status(), key: sent['x-refresh-recovery-key'] };
  }

  test('a page reloaded while its refresh is unanswered recovers the SAME new token and stays signed in', async ({
    page,
    context,
    playwright,
  }) => {
    const me = await signUp(context, 'reloadmid');
    const org = await createOrg(me);
    await page.goto(`/o/${org.slug}/dashboard`);
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
    await page.goto('about:blank');
    await expireAccessToken(context, me.id);
    const elsewhere = await playwright.request.newContext({ baseURL: WEB_URL });

    let processed!: (v: { status: number; key?: string }) => void;
    const wasProcessed = new Promise<{ status: number; key?: string }>((r) => (processed = r));
    let finished!: () => void;
    const done = new Promise<void>((r) => (finished = r));
    let calls = 0;
    await page.route(REFRESH_URL, async (route) => {
      calls++;
      if (calls > 1) return route.continue(); // every later refresh goes through normally
      processed(await processWithoutAnswering(route, elsewhere));
      await done; // never answered: the reload below cancels this request
      await route.abort().catch(() => undefined);
    });

    try {
      void page.goto(`/o/${org.slug}/dashboard`).catch(() => undefined);
      const first = await wasProcessed;
      expect(first.status).toBe(200); // the server has replaced the refresh token
      expect(first.key).toMatch(/^[A-Za-z0-9_-]{22}$/);
      // the recovery key was saved BEFORE the request, and no token is ever stored by the page
      const stored = await page.evaluate(() => ({ ...localStorage }));
      expect(stored[RECOVERY_STORAGE]).toBe(first.key);
      const savedText = JSON.stringify(stored);
      for (const cookie of await context.cookies(WEB_URL)) {
        if ([ACCESS_COOKIE, REFRESH_COOKIE].includes(cookie.name)) {
          expect(savedText).not.toContain(cookie.value);
        }
      }
      expect(savedText).not.toContain('eyJ'); // no JWT of any kind
      expect(await refreshTokens(me.id)).toEqual([{ revoked: true }, { revoked: false }]);

      // the person reloads; the next refresh repeats with the saved key
      await page.reload();
      await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/o/${org.slug}/dashboard`));
      expect((await context.request.get('/api/v1/auth/me')).status()).toBe(200);
      expect(calls).toBe(2); // the lost request, then the reloaded page's own refresh

      // recovered, not re-issued: still exactly two tokens, one live; no theft alarm
      expect(await refreshTokens(me.id)).toEqual([{ revoked: true }, { revoked: false }]);
      expect(await auditCount(me.id, 'auth.refresh_recovered')).toBe(1);
      expect(await auditCount(me.id, 'auth.refresh_token_reuse_detected')).toBe(0);
      expect(await page.evaluate((k) => localStorage.getItem(k), RECOVERY_STORAGE)).toBeNull(); // forgotten once answered
    } finally {
      finished();
      await elsewhere.dispose();
    }
  });

  test('a dropped answer in a live page is repeated once with the same key and the person stays signed in', async ({
    page,
    context,
    playwright,
  }) => {
    const me = await signUp(context, 'dropped');
    const org = await createOrg(me);
    await page.goto(`/o/${org.slug}/dashboard`);
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
    await page.goto('about:blank');
    await expireAccessToken(context, me.id);
    const elsewhere = await playwright.request.newContext({ baseURL: WEB_URL });

    const keys: (string | undefined)[] = [];
    let dropped = false;
    await page.route(REFRESH_URL, async (route) => {
      keys.push((await route.request().allHeaders())['x-refresh-recovery-key']);
      if (dropped) return route.continue();
      dropped = true;
      expect((await processWithoutAnswering(route, elsewhere)).status).toBe(200);
      await route.abort('connectionreset'); // the answer is lost in the network
    });

    try {
      await page.goto(`/o/${org.slug}/dashboard`);
      await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
      expect(keys).toHaveLength(2); // the request and one repeat
      expect(keys[1]).toBe(keys[0]); // with the SAME key
      expect(await refreshTokens(me.id)).toEqual([{ revoked: true }, { revoked: false }]);
      expect(await auditCount(me.id, 'auth.refresh_recovered')).toBe(1);
      expect(await auditCount(me.id, 'auth.refresh_token_reuse_detected')).toBe(0);
    } finally {
      await elsewhere.dispose();
    }
  });

  test('replaying a used refresh token WITHOUT its recovery key is still theft: the session ends', async ({
    page,
    context,
    playwright,
  }) => {
    const me = await signUp(context, 'replay');
    const org = await createOrg(me);
    await page.goto(`/o/${org.slug}/dashboard`);
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
    await page.goto('about:blank');

    // someone else uses the browser's refresh token (no recovery key), so the browser's copy is stale
    const refresh = (await context.cookies(WEB_URL + '/api/v1/auth')).find(
      (c) => c.name === REFRESH_COOKIE,
    )!;
    const elsewhere = await playwright.request.newContext({ baseURL: WEB_URL });
    const res = await elsewhere.post('/api/v1/auth/refresh', {
      headers: { 'X-Requested-With': 'worksync', Cookie: `${REFRESH_COOKIE}=${refresh.value}` },
    });
    expect(res.status()).toBe(200);
    await elsewhere.dispose();

    await expireAccessToken(context, me.id);
    await page.goto(`/o/${org.slug}/dashboard`); // the page refreshes with a key; the old token is revoked
    await expect(page).toHaveURL(/\/login/);
    expect((await context.request.get('/api/v1/auth/me')).status()).toBe(401);
    expect(await auditCount(me.id, 'auth.refresh_token_reuse_detected')).toBe(1);
    expect((await refreshTokens(me.id)).every((t) => t.revoked)).toBe(true); // the whole family
  });

  test('two tabs opened together after the access token expired both stay signed in, and nothing is revoked', async ({
    page,
    context,
  }) => {
    const me = await signUp(context, 'twotabs');
    const org = await createOrg(me);
    await page.goto(`/o/${org.slug}/dashboard`);
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
    const second = await context.newPage();
    await page.goto('about:blank');
    await expireAccessToken(context, me.id);

    const answers: number[] = [];
    for (const p of [page, second]) {
      p.on('response', (res) => {
        if (res.url().endsWith('/api/v1/auth/refresh')) answers.push(res.status());
      });
    }
    await Promise.all([
      page.goto(`/o/${org.slug}/dashboard`),
      second.goto(`/o/${org.slug}/dashboard`),
    ]);
    for (const p of [page, second]) {
      await expect(p.getByRole('button', { name: 'Account menu' })).toBeVisible();
    }

    expect(answers.length).toBeGreaterThanOrEqual(1);
    expect(answers.every((s) => s === 200)).toBe(true); // nobody was refused
    const tokens = await refreshTokens(me.id);
    expect(tokens.filter((t) => !t.revoked)).toHaveLength(1); // one live session, not corrupted
    expect(await auditCount(me.id, 'auth.refresh_token_reuse_detected')).toBe(0);
    expect((await context.request.get('/api/v1/auth/me')).status()).toBe(200);
    for (const p of [page, second]) {
      expect(await p.evaluate((k) => localStorage.getItem(k), RECOVERY_STORAGE)).toBeNull();
    }
  });

  test('without any session cookie the person is sent to the login page', async ({
    page,
    context,
  }) => {
    const me = await signUp(context, 'nocookie');
    const org = await createOrg(me);
    await context.clearCookies();
    await page.goto(`/o/${org.slug}/dashboard`);
    await expect(page).toHaveURL(/\/login\?next=/);
  });
});
