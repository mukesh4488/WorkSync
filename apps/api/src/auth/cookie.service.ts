import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CookieOptions, Response } from 'express';
import type { Env } from '../config/env';

export const ACCESS_COOKIE = 'ws_access';
export const REFRESH_COOKIE = 'ws_refresh';
// The refresh cookie is only sent to the auth endpoints, never to normal API calls.
const REFRESH_COOKIE_PATH = '/api/v1/auth';

/**
 * Cookie settings:
 *  - httpOnly: JavaScript in the page cannot read the tokens (stops XSS theft).
 *  - sameSite=lax: not sent on cross-site POST requests (helps against CSRF).
 *  - secure: HTTPS only (always on in production).
 */
@Injectable()
export class CookieService {
  private readonly secure: boolean;
  private readonly accessMaxAgeMs: number;
  private readonly refreshMaxAgeMs: number;

  constructor(config: ConfigService<Env, true>) {
    const explicit = config.get('COOKIE_SECURE', { infer: true });
    this.secure =
      explicit !== undefined
        ? explicit === 'true'
        : config.get('NODE_ENV', { infer: true }) === 'production';
    this.accessMaxAgeMs = config.get('ACCESS_TOKEN_TTL_MINUTES', { infer: true }) * 60 * 1000;
    this.refreshMaxAgeMs =
      config.get('REFRESH_TOKEN_TTL_DAYS', { infer: true }) * 24 * 60 * 60 * 1000;
  }

  private base(path: string, maxAge?: number): CookieOptions {
    return { httpOnly: true, secure: this.secure, sameSite: 'lax', path, maxAge };
  }

  setAuthCookies(res: Response, accessToken: string, refreshToken: string): void {
    res.cookie(ACCESS_COOKIE, accessToken, this.base('/', this.accessMaxAgeMs));
    res.cookie(REFRESH_COOKIE, refreshToken, this.base(REFRESH_COOKIE_PATH, this.refreshMaxAgeMs));
  }

  clearAuthCookies(res: Response): void {
    res.clearCookie(ACCESS_COOKIE, this.base('/'));
    res.clearCookie(REFRESH_COOKIE, this.base(REFRESH_COOKIE_PATH));
  }
}
