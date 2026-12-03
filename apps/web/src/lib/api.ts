/**
 * The only place in the frontend that talks to the backend.
 *
 *  - Sends cookies (credentials: 'include') so the HttpOnly login cookies are used.
 *    The browser keeps the tokens; JavaScript never sees them.
 *  - Adds the "X-Requested-With: worksync" header the API requires (CSRF protection).
 *  - If a request fails with 401 (access token expired) it silently refreshes the
 *    session ONCE and retries the request.
 *  - Refreshing is serialised: one refresh at a time per tab (shared promise) and
 *    one at a time across ALL tabs (Web Locks). Refresh tokens are single-use, so two
 *    simultaneous refreshes would look like token theft and log the user out.
 */

const API_BASE = '/api/v1';
const REFRESH_LOCK_NAME = 'worksync-refresh';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: { field: string; message: string }[],
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface ErrorBody {
  message?: string | string[];
  details?: { field: string; message: string }[];
  requestId?: string;
}

// Paths where a 401 means "wrong credentials / no session", never "try refreshing".
const NO_REFRESH_PATHS = ['/auth/login', '/auth/register', '/auth/refresh', '/auth/logout'];

let onSessionExpired: (() => void) | undefined;

/** The auth layer registers a callback to run when the session can no longer be refreshed. */
export function setSessionExpiredHandler(handler: (() => void) | undefined): void {
  onSessionExpired = handler;
}

function buildHeaders(hasBody: boolean): HeadersInit {
  return {
    'X-Requested-With': 'worksync',
    Accept: 'application/json',
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
  };
}

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  // File uploads send a FormData body: the browser must set the Content-Type itself (it adds the
  // multipart boundary), so we must not set "application/json" for those.
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  return fetch(`${API_BASE}${path}`, {
    method,
    credentials: 'include',
    headers: buildHeaders(body !== undefined && !isForm),
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
}

async function toApiError(res: Response): Promise<ApiError> {
  let parsed: ErrorBody = {};
  try {
    parsed = (await res.json()) as ErrorBody;
  } catch {
    /* response had no JSON body */
  }
  const message = Array.isArray(parsed.message) ? parsed.message.join(', ') : parsed.message;
  return new ApiError(
    res.status,
    message ?? `Request failed (${res.status})`,
    parsed.details,
    parsed.requestId,
  );
}

let refreshInFlight: Promise<boolean> | null = null;

async function doRefresh(): Promise<boolean> {
  try {
    const res = await send('POST', '/auth/refresh');
    return res.ok;
  } catch {
    return false;
  }
}

/** Refreshes the session. Safe to call from many places at once. Resolves true on success. */
export function refreshSession(): Promise<boolean> {
  if (!refreshInFlight) {
    const run = async (): Promise<boolean> =>
      typeof navigator !== 'undefined' && navigator.locks
        ? await navigator.locks.request(REFRESH_LOCK_NAME, doRefresh)
        : await doRefresh();
    refreshInFlight = run().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

export async function apiRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res = await send(method, path, body);

  if (res.status === 401 && !NO_REFRESH_PATHS.includes(path)) {
    if (await refreshSession()) {
      res = await send(method, path, body);
    }
    if (res.status === 401) onSessionExpired?.();
  }

  if (!res.ok) throw await toApiError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Downloads a file as a Blob (with the same silent session refresh as every other request). */
export async function apiDownload(path: string): Promise<Blob> {
  let res = await send('GET', path);
  if (res.status === 401) {
    if (await refreshSession()) res = await send('GET', path);
    if (res.status === 401) onSessionExpired?.();
  }
  if (!res.ok) throw await toApiError(res);
  return res.blob();
}

export const api = {
  get: <T>(path: string) => apiRequest<T>('GET', path),
  /** Upload files: pass a FormData (the file goes in a field named "file"). */
  upload: <T>(path: string, form: FormData) => apiRequest<T>('POST', path, form),
  post: <T>(path: string, body?: unknown) => apiRequest<T>('POST', path, body ?? {}),
  patch: <T>(path: string, body: unknown) => apiRequest<T>('PATCH', path, body),
  put: <T>(path: string, body: unknown) => apiRequest<T>('PUT', path, body),
  delete: <T>(path: string, body?: unknown) => apiRequest<T>('DELETE', path, body),
};
