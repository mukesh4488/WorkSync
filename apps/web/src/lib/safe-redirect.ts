/**
 * After login we send people back to the page they wanted (?next=/some/path).
 * Only same-site relative paths are allowed; otherwise an attacker could craft a
 * link like /login?next=https://evil.example and bounce users to a fake site ("open redirect").
 */
export function safeRedirectPath(next: string | null | undefined, fallback = '/dashboard'): string {
  if (!next) return fallback;
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return fallback;
  if (/^\/(login|register)(\/|\?|$)/.test(next)) return fallback;
  return next;
}
