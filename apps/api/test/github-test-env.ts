// Imported FIRST by GitHub tests: the app reads its settings when AppModule is first loaded, so
// these must be in place before any other import runs.
import { randomBytes } from 'node:crypto';

export const FAKE_GITHUB_PORT = 39871;
export const FAKE_GITHUB_URL = `http://127.0.0.1:${FAKE_GITHUB_PORT}`;
export const TEST_TOKEN_KEY = randomBytes(32).toString('base64');

Object.assign(process.env, {
  GITHUB_CLIENT_ID: 'test-client',
  GITHUB_CLIENT_SECRET: 'test-secret',
  GITHUB_TOKEN_ENCRYPTION_KEY: TEST_TOKEN_KEY,
  API_PUBLIC_URL: 'https://api.example.test',
  GITHUB_API_URL: FAKE_GITHUB_URL,
  GITHUB_OAUTH_URL: FAKE_GITHUB_URL,
});
