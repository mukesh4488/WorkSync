import { expect, test } from '@playwright/test';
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

  // KNOWN LIMITATION (reported in IMPLEMENTATION_STATUS, Phase 14; needs a decision before it is
  // changed because it touches how refresh tokens are protected). The server replaces the refresh
  // token on every refresh, and presenting an already-replaced token ends the whole session (theft
  // protection). If the answer to a refresh is lost (the tab is reloaded or closed at that very
  // moment), the browser keeps the replaced token and the person is signed out at the next visit.
  // This test reproduces that without timing luck: the refresh is made "elsewhere" with the
  // browser's token, so the browser never receives the new one. It is marked as an expected
  // failure; when the behaviour is fixed it will start passing and must then be un-marked.
  test.fail(
    'a refresh whose answer was lost does not sign the person out (known limitation)',
    async ({ page, context, playwright }) => {
      const me = await signUp(context, 'lostanswer');
      const org = await createOrg(me);
      await page.goto(`/o/${org.slug}/dashboard`);
      await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
      await page.goto('about:blank');

      const refresh = (await context.cookies(WEB_URL + '/api/v1/auth')).find(
        (c) => c.name === REFRESH_COOKIE,
      )!;
      const elsewhere = await playwright.request.newContext({ baseURL: WEB_URL });
      const res = await elsewhere.post('/api/v1/auth/refresh', {
        headers: { 'X-Requested-With': 'worksync', Cookie: `${REFRESH_COOKIE}=${refresh.value}` },
      });
      expect(res.status()).toBe(200); // the server replaced the token; the browser was not told
      await elsewhere.dispose();

      await expireAccessToken(context, me.id);
      await page.goto(`/o/${org.slug}/dashboard`);
      await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible({
        timeout: 5_000,
      });
    },
  );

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
