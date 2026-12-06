import { Client } from 'pg';
import { databaseUrl } from './stack';

/** Read-only look at the e2e database, for checks the page cannot show (token rows, audit rows). */
export async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows as T[];
  } finally {
    await client.end();
  }
}

export interface TokenRow {
  revoked: boolean;
}

/** The person's refresh tokens, oldest first: `revoked` says whether each one is used up. */
export const refreshTokens = (userId: string) =>
  rows<TokenRow>(
    'SELECT ("revokedAt" IS NOT NULL) AS revoked FROM refresh_tokens WHERE "userId" = $1 ORDER BY "createdAt"',
    [userId],
  );

export const auditCount = async (userId: string, action: string) =>
  Number(
    (
      await rows<{ n: string }>(
        'SELECT count(*) AS n FROM audit_logs WHERE "actorId" = $1 AND action = $2',
        [userId, action],
      )
    )[0]!.n,
  );
