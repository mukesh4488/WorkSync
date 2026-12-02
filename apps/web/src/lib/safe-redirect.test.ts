import { describe, expect, it } from 'vitest';
import { safeRedirectPath } from './safe-redirect';

describe('safeRedirectPath', () => {
  it('allows normal in-app paths', () => {
    expect(safeRedirectPath('/projects/42?tab=board')).toBe('/projects/42?tab=board');
  });
  it('falls back when empty', () => {
    expect(safeRedirectPath(null)).toBe('/dashboard');
    expect(safeRedirectPath('')).toBe('/dashboard');
  });
  it.each([
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    'javascript:alert(1)',
    'dashboard',
  ])('blocks %s', (value) => {
    expect(safeRedirectPath(value)).toBe('/dashboard');
  });
  it('does not bounce back to the login screens', () => {
    expect(safeRedirectPath('/login')).toBe('/dashboard');
    expect(safeRedirectPath('/register?x=1')).toBe('/dashboard');
  });
});
