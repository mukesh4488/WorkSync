import { ConfigService } from '@nestjs/config';
import { CookieService } from './cookie.service';

function build(values: Record<string, unknown>) {
  const config = { get: (key: string) => values[key] } as unknown as ConfigService<never, true>;
  const cookie = jest.fn();
  const res = { cookie, clearCookie: jest.fn() };
  new CookieService(config as never).setAuthCookies(res as never, 'access', 'refresh');
  return cookie.mock.calls;
}

const base = { ACCESS_TOKEN_TTL_MINUTES: 15, REFRESH_TOKEN_TTL_DAYS: 14 };

describe('CookieService', () => {
  it('marks cookies Secure in production by default', () => {
    const [[, , access], [, , refresh]] = build({ ...base, NODE_ENV: 'production' });
    expect(access).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    expect(refresh).toMatchObject({ httpOnly: true, secure: true, path: '/api/v1/auth' });
  });

  it('allows non-Secure cookies in local development', () => {
    const [[, , access]] = build({ ...base, NODE_ENV: 'development' });
    expect(access).toMatchObject({ secure: false, httpOnly: true });
  });

  it('honours an explicit COOKIE_SECURE setting', () => {
    const [[, , access]] = build({ ...base, NODE_ENV: 'development', COOKIE_SECURE: 'true' });
    expect(access).toMatchObject({ secure: true });
  });
});
