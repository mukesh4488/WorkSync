/** What the page says after GitHub sends the person back (a fixed code, never GitHub's own text). */
export const CONNECT_MESSAGES: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: 'GitHub is connected.' },
  denied: { ok: false, text: 'GitHub access was not approved, so nothing was connected.' },
  invalid: {
    ok: false,
    text: 'That connection link was not valid or has expired. Please try connecting again.',
  },
  failed: { ok: false, text: 'GitHub could not be connected. Please try again in a moment.' },
  other_account: {
    ok: false,
    text: 'This organization is connected to a different GitHub account and has repositories attached. Disconnect first, then connect the new account.',
  },
};

/** Only follow an address that is a plain web address (the server builds it, this is a safety net). */
export function isSafeRedirect(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/** Shows a link only if it is a normal https address (the text came from GitHub through the server). */
export function safeHttpsUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}
