import { expect, test } from '@playwright/test';
import { PASSWORD, emailFor } from '../support/seed';

test.describe('sign up, sign in, sign out', () => {
  test('a new person registers, creates an organization, signs out, and signs back in', async ({
    page,
  }) => {
    const email = emailFor('ada');
    await page.goto('/dashboard');
    // not signed in: the protected page sends them to the login page and remembers where they wanted to go
    await expect(page).toHaveURL(/\/login\?next=/);

    await page
      .getByRole('link', { name: /create (an )?account|sign up|register/i })
      .first()
      .click();
    await page.getByLabel('Full name').fill('Ada Tester');
    await page.getByLabel('Work email').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Create account' }).click();

    // a brand-new account has no organization yet
    await expect(page).toHaveURL(/\/organizations\/new/);
    await page.getByLabel('Organization name').fill('Browser Test Org');
    await page.getByRole('button', { name: 'Create organization' }).click();
    await expect(page).toHaveURL(/\/o\/[^/]+\/dashboard/);

    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);

    // after signing out, a protected page is closed again
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/login\?next=/);

    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    // signing in returns them to where they were going: their organization's dashboard
    await expect(page).toHaveURL(/\/o\/[^/]+\/dashboard/);
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
  });

  test('a wrong password is refused with a message and nobody is signed in', async ({
    page,
    request,
  }) => {
    const email = emailFor('grace');
    const res = await request.post('/api/v1/auth/register', {
      headers: { 'X-Requested-With': 'worksync' },
      data: { name: 'Grace Tester', email, password: PASSWORD },
    });
    expect(res.status()).toBe(201);
    await request.post('/api/v1/auth/logout', { headers: { 'X-Requested-With': 'worksync' } });

    await page.goto('/login');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password', { exact: true }).fill('Wrong-Password-1!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
    await page.goto('/organizations/new');
    await expect(page).toHaveURL(/\/login/);
  });
});
