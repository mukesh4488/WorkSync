import { randomBytes } from 'node:crypto';

/** "Acme Corp, Inc." -> "acme-corp-inc". Accents are removed; only a-z, 0-9 and "-" remain. */
export function slugify(input: string, fallback = 'item', maxLength = 40): string {
  const slug = input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return slug || fallback;
}

/** Short random suffix used to resolve slug collisions, e.g. "acme" -> "acme-k3f9". */
export function randomSuffix(length = 4): string {
  return randomBytes(8)
    .toString('hex')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, length);
}
