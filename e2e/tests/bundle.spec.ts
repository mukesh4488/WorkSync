import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { ROOT } from '../support/stack';

/**
 * Size guard for the website's JavaScript. Today it is ONE file of about 1,790 kB (518 kB
 * compressed): every screen is in it, nothing is loaded on demand. That is a known limit (see
 * IMPLEMENTATION_STATUS, Phase 14), not a target. The budget sits a little above today's size, so
 * the bundle can only grow by a decision, and splitting it by screen will lower the numbers here.
 */
const BUDGET = { rawKb: 1950, gzipKb: 560 };

test('the built website stays within its JavaScript size budget', () => {
  const dir = path.join(ROOT, 'apps/web/dist/assets');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  expect(files.length, 'run `npm run build` first').toBeGreaterThan(0);
  const raw = files.map((f) => fs.readFileSync(path.join(dir, f)));
  const text = raw.map((b) => b.toString('utf8')).join('\n');
  expect(
    text.includes('Download the React DevTools'),
    'the website was built as a DEVELOPMENT build (NODE_ENV=development is set in this shell, for example by loading .env into it). Build in a shell where NODE_ENV is unset or "production".',
  ).toBe(false);
  const rawKb = raw.reduce((n, b) => n + b.length, 0) / 1024;
  const gzipKb = raw.reduce((n, b) => n + gzipSync(b).length, 0) / 1024;
  expect(Math.round(rawKb), 'raw kB').toBeLessThanOrEqual(BUDGET.rawKb);
  expect(Math.round(gzipKb), 'gzip kB').toBeLessThanOrEqual(BUDGET.gzipKb);
});
