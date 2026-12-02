import type { INestApplication } from '@nestjs/common';
import { browser, createTestApp, resetDatabase } from './helpers';

// This file turns rate limiting ON (the other test files leave it off).
process.env.THROTTLE_DISABLED = 'false';

describe('Rate limiting (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
    await resetDatabase(app);
  });
  afterAll(async () => {
    await app.close();
  });

  it('blocks brute-force login attempts after 10 tries per minute', async () => {
    const b = browser(app);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await b
        .post('/api/v1/auth/login')
        .send({ email: 'victim@example.com', password: 'GuessNumber1' });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});
