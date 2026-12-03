/**
 * Makes user-typed text safe to use inside a "contains" search.
 * In SQL's LIKE, "%" means "anything" and "_" means "any single character"; Prisma passes the
 * text through unchanged, so without this a search for "%" would match every row.
 * (This is about correct search behaviour; the query itself is already parameterized.)
 */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}
