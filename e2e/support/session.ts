import type { BrowserContext } from '@playwright/test';
import jwt from 'jsonwebtoken';
import { WEB_URL } from './stack';

export const ACCESS_COOKIE = 'ws_access';
export const REFRESH_COOKIE = 'ws_refresh';

export async function cookieValue(
  context: BrowserContext,
  name: string,
): Promise<string | undefined> {
  return (await context.cookies(WEB_URL)).find((c) => c.name === name)?.value;
}

/**
 * Makes the person's access token expire, the way it does after 15 minutes: the cookie stays, but
 * holds a correctly signed token whose time has passed. The server must refuse it, and the page
 * must quietly get a new one with the refresh cookie. (Waiting 15 real minutes is not an option;
 * a token signed with the same secret and an old time is what the server itself would see.)
 */
export async function expireAccessToken(context: BrowserContext, userId: string): Promise<string> {
  const secret = process.env.JWT_ACCESS_SECRET;
  if (!secret) throw new Error('JWT_ACCESS_SECRET is not set');
  const now = Math.floor(Date.now() / 1000);
  const expired = jwt.sign({ iat: now - 1800, exp: now - 900 }, secret, {
    algorithm: 'HS256',
    subject: userId,
  });
  await context.addCookies([
    { name: ACCESS_COOKIE, value: expired, url: WEB_URL, httpOnly: true, sameSite: 'Lax' },
  ]);
  return expired;
}
