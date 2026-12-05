import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';
import { PORTS, ROOT, stackEnv, WEB_URL } from './support/stack';

const env = stackEnv();
const here = (...p: string[]) => path.join(ROOT, ...p);

/**
 * Browser end-to-end tests. Needs the project built (`npm run build`), Postgres and Redis running.
 * One worker and no retries: tests are deterministic, so a failure is a real failure.
 */
export default defineConfig({
  testDir: './tests',
  globalSetup: './global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: './.results',
  use: {
    baseURL: WEB_URL,
    trace: 'off',
    screenshot: 'only-on-failure',
    // Uses the browser already installed on the machine when there is one.
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'node dist/main.js',
      cwd: here('apps/api'),
      env,
      url: `http://localhost:${PORTS.api}/api/v1/health`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'node dist/main.js',
      cwd: here('apps/collaboration'),
      env,
      port: PORTS.collab,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `npx vite preview --port ${PORTS.web} --strictPort --host localhost`,
      cwd: here('apps/web'),
      env,
      url: WEB_URL,
      stderr: 'ignore', // the preview proxy logs harmless socket resets when a page closes
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
