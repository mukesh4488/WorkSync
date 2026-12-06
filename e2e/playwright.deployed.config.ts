import { defineConfig, devices } from '@playwright/test';

/**
 * Browser checks against an ALREADY RUNNING production stack (docker-compose.prod.yml behind a TLS
 * front). Nothing is started here. Not part of `npm run test:all`: it needs the stack.
 *
 *   DEPLOYED_URL=https://localhost:8443 npx playwright test -c e2e/playwright.deployed.config.ts
 *
 * The stack's rate limit is ON (as in production), so these tests make few requests.
 */
export default defineConfig({
  testDir: './deployed',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  outputDir: './.results',
  use: {
    baseURL: process.env.DEPLOYED_URL ?? 'https://localhost:8443',
    // the verification front uses a self-signed certificate
    ignoreHTTPSErrors: true,
    trace: 'off',
    screenshot: 'only-on-failure',
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
