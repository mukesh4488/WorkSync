import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, refreshSession, setSessionExpiredHandler } from './api';

function jsonResponse(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('api client', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    setSessionExpiredHandler(undefined);
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends cookies and the CSRF header', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    await api.post('/auth/login', { email: 'a@b.co', password: 'x' });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/v1/auth/login');
    expect(init?.credentials).toBe('include');
    expect((init?.headers as Record<string, string>)['X-Requested-With']).toBe('worksync');
  });

  it('turns error responses into ApiError with field details', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {
        message: 'Validation failed',
        details: [{ field: 'password', message: 'too short' }],
        requestId: 'req-1',
      }),
    );
    const error = await api.post('/auth/register', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400, requestId: 'req-1' });
    expect((error as ApiError).details?.[0]?.field).toBe('password');
  });

  it('refreshes once and retries when the access token expired', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(401, { message: 'Not authenticated' })) // original
      .mockResolvedValueOnce(jsonResponse(200, { user: {} })) // refresh
      .mockResolvedValueOnce(jsonResponse(200, { user: { id: '1' } })); // retry

    const result = await api.get<{ user: { id: string } }>('/auth/me');
    expect(result.user.id).toBe('1');
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/api/v1/auth/me',
      '/api/v1/auth/refresh',
      '/api/v1/auth/me',
    ]);
  });

  it('runs only ONE refresh when several requests expire at the same time', async () => {
    let refreshCalls = 0;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/auth/refresh')) {
        refreshCalls++;
        return jsonResponse(200, {});
      }
      // First attempt of each request fails; retries succeed.
      const seen = (fetchMock.mock.calls as unknown[][]).filter((c) => c[0] === url).length;
      return seen <= 3 ? jsonResponse(401, {}) : jsonResponse(200, { ok: true });
    });

    await Promise.all([api.get('/a'), api.get('/a'), api.get('/a')]);
    expect(refreshCalls).toBe(1);
  });

  it('tells the app the session expired when refresh fails', async () => {
    const expired = vi.fn();
    setSessionExpiredHandler(expired);
    fetchMock.mockResolvedValue(jsonResponse(401, { message: 'Not authenticated' }));

    await expect(api.get('/auth/me')).rejects.toMatchObject({ status: 401 });
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('does not try to refresh when login itself returns 401', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { message: 'Invalid email or password' }));
    await expect(api.post('/auth/login', {})).rejects.toMatchObject({
      status: 401,
      message: 'Invalid email or password',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns undefined for 204 responses', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(api.post('/auth/logout')).resolves.toBeUndefined();
  });
  describe('refresh recovery key (ADR-035, point 9)', () => {
    const STORAGE = 'worksync.refresh-recovery-key';
    const keyOf = (call: Parameters<typeof fetch>) =>
      (call[1]?.headers as Record<string, string>)['X-Refresh-Recovery-Key'];

    it('saves a random key BEFORE sending the refresh, sends it, and forgets it once answered', async () => {
      let savedAtSend: string | null = null;
      fetchMock.mockImplementationOnce(async () => {
        savedAtSend = localStorage.getItem(STORAGE);
        return jsonResponse(200, {});
      });

      await expect(refreshSession()).resolves.toBe(true);

      const sent = keyOf(fetchMock.mock.calls[0]!);
      expect(sent).toMatch(/^[A-Za-z0-9_-]{22}$/); // 16 random bytes, base64url
      expect(savedAtSend).toBe(sent); // persisted before the request left
      expect(localStorage.getItem(STORAGE)).toBeNull();
    });

    it('uses a different key for each separate refresh', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, {}));
      await refreshSession();
      await refreshSession();
      expect(keyOf(fetchMock.mock.calls[0]!)).not.toBe(keyOf(fetchMock.mock.calls[1]!));
    });

    it('forgets the key when the answer is a refusal (the session is over)', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(401, {}));
      await expect(refreshSession()).resolves.toBe(false);
      expect(localStorage.getItem(STORAGE)).toBeNull();
    });

    it('repeats once with the SAME key when no answer arrives, and succeeds', async () => {
      fetchMock
        .mockRejectedValueOnce(new TypeError('network lost'))
        .mockResolvedValueOnce(jsonResponse(200, {}));

      await expect(refreshSession()).resolves.toBe(true);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(keyOf(fetchMock.mock.calls[1]!)).toBe(keyOf(fetchMock.mock.calls[0]!));
      expect(localStorage.getItem(STORAGE)).toBeNull();
    });

    it('keeps the key when there was never an answer, and a later page load repeats with it', async () => {
      fetchMock.mockRejectedValue(new TypeError('network lost'));
      await expect(refreshSession()).resolves.toBe(false);
      const kept = localStorage.getItem(STORAGE);
      expect(kept).toBe(keyOf(fetchMock.mock.calls[0]!));

      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
      await expect(refreshSession()).resolves.toBe(true); // "the next page load"
      expect(keyOf(fetchMock.mock.calls[0]!)).toBe(kept);
      expect(localStorage.getItem(STORAGE)).toBeNull();
    });

    it('never stores an access or refresh token: the key is the only thing saved', async () => {
      fetchMock.mockRejectedValue(new TypeError('network lost'));
      await refreshSession();
      expect(localStorage.length).toBe(1);
      expect(Object.keys(localStorage)).toEqual([STORAGE]);
    });

    it('a new login or a logout drops a pending key', async () => {
      localStorage.setItem(STORAGE, 'A'.repeat(22));
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await api.post('/auth/logout');
      expect(localStorage.getItem(STORAGE)).toBeNull();
    });

    it('ignores a damaged saved key and makes a new one', async () => {
      localStorage.setItem(STORAGE, 'not valid!');
      fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
      await refreshSession();
      expect(keyOf(fetchMock.mock.calls[0]!)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    });
  });
});
