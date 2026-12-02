import { randomSuffix, slugify } from './slug.util';

describe('slugify', () => {
  it('lowercases and joins words with dashes', () => {
    expect(slugify('Acme Corp, Inc.')).toBe('acme-corp-inc');
  });
  it('strips accents', () => {
    expect(slugify('Café Münchën')).toBe('cafe-munchen');
  });
  it('removes unsafe characters, including path and HTML characters', () => {
    expect(slugify('../../etc/<script>')).toBe('etc-script');
  });
  it('falls back when nothing usable is left', () => {
    expect(slugify('!!!', 'org')).toBe('org');
    expect(slugify('日本語', 'org')).toBe('org');
  });
  it('limits the length and never ends with a dash', () => {
    const slug = slugify('a'.repeat(39) + ' bbbbbb', 'x', 40);
    expect(slug.length).toBeLessThanOrEqual(40);
    expect(slug.endsWith('-')).toBe(false);
  });
});

describe('randomSuffix', () => {
  it('is short, lowercase alphanumeric and varies', () => {
    const a = randomSuffix();
    expect(a).toMatch(/^[a-z0-9]{4}$/);
    expect(new Set(Array.from({ length: 20 }, () => randomSuffix())).size).toBeGreaterThan(1);
  });
});
