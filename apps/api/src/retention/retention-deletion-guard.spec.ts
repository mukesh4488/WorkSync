import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Step S2 of ADR-041 deletes ONE thing: COMPLETED outbox rows older than the period. This guard reads the
 * SOURCE of the retention module (not the tests) and fails if anything else could ever be deleted or
 * changed, if the one delete statement loses a condition, if anything schedules or exposes retention, or
 * if the application's own clock is used for a decision. It is a guard, not a proof: the proof is the
 * e2e test against a real PostgreSQL (disposable test database) and the mutation checks.
 *
 * It REPLACES the S1 guard ("no deletion at all"), which said it had to be replaced on purpose when a
 * deletion arrived. The rule is now an allowlist: exactly one file (`outbox-prune.ts`) may contain
 * exactly one data-changing statement, of exactly one shape. Refresh tokens (S3) and a schedule (S4)
 * will each need this guard changed again, on purpose, with review.
 */

/** Code without comments, so a word in an explanation is not mistaken for a statement. */
export const code = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** The contents of every string and template literal in `text` (that is where SQL lives). */
export function literals(text: string): string[] {
  return [...code(text).matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => m[2] ?? '');
}

/** Any word that changes data or structure, in ANY letter case: `delete from x` is as bad as `DELETE`. */
const FORBIDDEN_SQL =
  /\b(delete|update|insert|truncate|drop|alter|create|grant|revoke|merge|copy|vacuum|reindex|cluster|lock|call|do)\b/i;

export function forbiddenSql(text: string): string[] {
  return literals(text).flatMap((l) => (FORBIDDEN_SQL.exec(l) ? [l] : []));
}

/** Prisma calls that write (the audit entry's `create` is the one allowed exception, checked apart). */
export function writeCalls(text: string): string[] {
  return [
    ...code(text).matchAll(/\.(delete|deleteMany|update|updateMany|upsert|createMany)\s*\(/g),
  ].map((m) => m[0]);
}

/** The SQL text handed to `$executeRawUnsafe`, whichever quote it is written in (a quote may sit inside). */
export function unsafeSql(text: string): string[] {
  return [
    ...code(text).matchAll(/\$executeRawUnsafe\s*\(\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`)/g),
  ].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
}

/** The words of `sql` that change data, lower-cased, after removing the locking clause of a SELECT. */
export function verbs(sql: string): string[] {
  const withoutLockClause = sql.replace(/\bFOR\s+UPDATE\s+SKIP\s+LOCKED\b/gi, ' ');
  return [...withoutLockClause.matchAll(new RegExp(FORBIDDEN_SQL.source, 'gi'))].map((m) =>
    (m[1] ?? '').toLowerCase(),
  );
}

/**
 * What the one file that may delete must look like. Returns every way `text` breaks the rule, so a
 * regression names what was lost (an empty list = the file is as approved).
 */
export function pruneFileViolations(text: string): string[] {
  const problems: string[] = [];
  const flagged = forbiddenSql(text.replace(/\bFOR\s+UPDATE\s+SKIP\s+LOCKED\b/gi, 'FOR SHARE'));
  const deletes = literals(text).filter((l) => /\bdelete\b/i.test(l));
  if (deletes.length !== 1)
    problems.push(`expected exactly one DELETE statement, found ${deletes.length}`);
  if (flagged.length !== deletes.length)
    problems.push('another data-changing statement is present');
  const sql = deletes[0] ?? '';
  const collapse = sql.replace(/\s+/g, ' ').trim();
  if (
    !/^WITH "picked" AS MATERIALIZED \( ?SELECT "id" FROM "outbox_events" WHERE /.test(collapse) ||
    !/ DELETE FROM "outbox_events" USING "picked" WHERE /.test(collapse)
  )
    problems.push(
      'the statement is not the approved single-evaluation form on "outbox_events" only',
    );
  if (!/\bAS MATERIALIZED\b/.test(collapse))
    problems.push('the selection is not MATERIALIZED (it could run once per row and ignore LIMIT)');
  if (verbs(sql).join() !== 'delete') problems.push('the statement uses a verb other than DELETE');
  if ((collapse.match(/"status" = 'COMPLETED'/g) ?? []).length !== 2)
    problems.push('the COMPLETED status test must appear twice (selection and delete)');
  if ((collapse.match(/"completedAt" < \$\{cutoff\}::timestamptz/g) ?? []).length !== 2)
    problems.push('the strict completedAt < cutoff test must appear twice (selection and delete)');
  if (/<=|>=|\bOR\b|\bIS NULL\b|\bNOT\b/i.test(collapse.replace(/IS NOT NULL/gi, '')))
    problems.push('the statement widens the condition (<=, OR, NOT, IS NULL)');
  if (!/FOR UPDATE SKIP LOCKED\)/i.test(collapse))
    problems.push('rows are not selected FOR UPDATE SKIP LOCKED');
  if (!/LIMIT \$\{limit\} FOR UPDATE/.test(collapse)) problems.push('the selection has no LIMIT');
  const forTables = collapse.replace(/\bFOR UPDATE SKIP LOCKED\b/gi, '');
  const tables = [...forTables.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE|USING)\s+("[^"]+"|\w+)/gi)].map(
    (m) => m[1],
  );
  if (tables.some((t) => t !== '"outbox_events"' && t !== '"picked"'))
    problems.push('another table is named');
  if (/\b(organizationId|payload|actorId|userId|lastError)\b/i.test(collapse))
    problems.push('the statement reads or compares tenant, user or payload columns');
  if (/RETURNING/i.test(collapse)) problems.push('the statement returns row data');
  // The statement's own report of what it removed is checked, and a breach rolls the batch back.
  if (!/if \(removed > limit\) throw new RetentionLimitError\(limit, removed\)/.test(code(text)))
    problems.push('the runtime check "removed > limit" is missing');
  return problems;
}

const DIR = __dirname;
const sources = readdirSync(DIR)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
  .map((f) => ({ file: f, text: readFileSync(join(DIR, f), 'utf8') }));
const PRUNE = 'outbox-prune.ts';
const others = sources.filter((s) => s.file !== PRUNE);
const prune = sources.find((s) => s.file === PRUNE)?.text ?? '';

describe('retention module, step S2: one delete, one shape, nothing else', () => {
  it('has exactly the files this step approved', () => {
    expect(sources.map((s) => s.file).sort()).toEqual([
      'outbox-prune.ts',
      'retention-policy.ts',
      'retention.config.ts',
      'retention.module.ts',
      'retention.service.ts',
    ]);
  });

  it.each(sources)('$file contains no Prisma write call except the audit entry', ({ text }) => {
    expect(writeCalls(text)).toEqual([]);
    const creates = [...code(text).matchAll(/(\w+(?:\.\w+)*)\.create\s*\(/g)].map((m) => m[1]);
    expect(creates.every((c) => c?.endsWith('auditLog'))).toBe(true);
  });

  it.each(others)(
    '$file (not the prune file) contains no data-changing SQL, in any letter case',
    ({ text }) => {
      expect(forbiddenSql(text)).toEqual([]);
    },
  );

  it.each(others)('$file runs raw SQL only as queries or SET statements', ({ text }) => {
    expect(unsafeSql(text).every((sql) => /^\s*SET\b/i.test(sql))).toBe(true);
    expect(code(text)).not.toMatch(/\$executeRaw`/);
    expect(code(text)).not.toMatch(/\$executeRawUnsafe\s*\(\s*[^'"`\s]/); // a variable could hide any SQL
  });

  it('the prune file holds exactly one delete statement, of the approved shape', () => {
    expect(pruneFileViolations(prune)).toEqual([]);
  });

  it('the prune file runs the delete as the one tagged $executeRaw and everything else as SET LOCAL', () => {
    expect([...code(prune).matchAll(/\$executeRaw`/g)]).toHaveLength(1);
    const sql = unsafeSql(prune);
    expect(sql).toHaveLength(2);
    expect(sql.every((x) => /^\s*SET LOCAL\b/i.test(x))).toBe(true);
    expect(code(prune)).not.toMatch(/\$executeRawUnsafe\s*\(\s*[^'"`\s]/);
  });

  it.each(sources)('$file never reads the application clock for a decision', ({ text }) => {
    expect(code(text)).not.toMatch(/\bnew Date\(\s*\)/);
    expect(code(text)).not.toMatch(/Date\.now\(\)/);
  });

  it.each(sources)('$file has no timer, schedule, route or controller', ({ text }) => {
    expect(code(text)).not.toMatch(
      /\b(setInterval|setTimeout|setImmediate|SchedulerRegistry|CronJob)\b|@(Cron|Interval|Timeout|Controller|Get|Post|Put|Patch|Delete)\b|node-cron|ScheduleModule/,
    );
    expect(code(text)).not.toMatch(/\bcontrollers\s*:/);
  });

  it('only the retention service calls the delete function, and nothing outside retention calls the service', () => {
    const root = join(DIR, '..');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)],
      );
    const outside = walk(root).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !f.startsWith(DIR),
    );
    for (const f of outside) {
      const t = readFileSync(f, 'utf8');
      expect(`${f}: ${/pruneCompletedOutboxBatch/.test(t)}`).toMatch(/: false$/);
      if (!f.endsWith('app.module.ts'))
        expect(`${f}: ${/RetentionService/.test(t)}`).toMatch(/: false$/);
    }
    expect(
      others.filter((s) => /pruneCompletedOutboxBatch\(/.test(code(s.text))).map((s) => s.file),
    ).toEqual(['retention.service.ts']);
    expect(readFileSync(join(root, 'app.module.ts'), 'utf8')).not.toMatch(/RetentionService/);
  });

  it('refresh tokens are not deleted, selected for deletion, or locked anywhere in the module', () => {
    for (const s of sources) {
      const lits = literals(s.text).join('\n');
      if (s.file === PRUNE) expect(lits).not.toMatch(/refresh_tokens|audit_logs/i);
      expect(code(s.text)).not.toMatch(/\.refreshToken\b/);
    }
  });
});

describe('the prune-file check itself rejects each way the delete could be loosened (mutation samples)', () => {
  /** A loosening of the approved file, applied INSIDE each test: if the file changes shape, the test fails by assertion. */
  const mutate = (from: string | RegExp, to: string) => (text: string) => text.replace(from, to);

  const loosened: [string, (text: string) => string][] = [
    [
      'the status condition removed from the delete',
      mutate(/\n *AND "outbox_events"\."status" = 'COMPLETED'/, ''),
    ],
    [
      'the cutoff comparison made non-strict in the delete',
      mutate(
        /"outbox_events"\."completedAt" < \$\{cutoff\}::timestamptz`;/,
        '"outbox_events"."completedAt" <= ${cutoff}::timestamptz`;',
      ),
    ],
    [
      'the completedAt condition removed from the selection',
      mutate(/\n *AND "completedAt" < \$\{cutoff\}::timestamptz\n *LIMIT/, '\n          LIMIT'),
    ],
    [
      'a status OR added',
      mutate(
        /WHERE "status" = 'COMPLETED'\n *AND "completedAt"/,
        `WHERE "status" = 'COMPLETED' OR "status" = 'FAILED'\n            AND "completedAt"`,
      ),
    ],
    ['the LIMIT removed', mutate(/ *LIMIT \$\{limit\}\n/, '')],
    ['SKIP LOCKED removed from the SQL', mutate(/FOR UPDATE SKIP LOCKED\)/, 'FOR UPDATE)')],
    [
      'MATERIALIZED removed (the form that ignored LIMIT)',
      mutate(/WITH "picked" AS MATERIALIZED/, 'WITH "picked" AS'),
    ],
    [
      'the old IN-subquery form brought back',
      mutate(
        /WITH "picked" AS MATERIALIZED \(/,
        'DELETE FROM "outbox_events" WHERE "id" IN (SELECT 1) AND "id" IN (',
      ),
    ],
    [
      'the runtime check removed',
      mutate(/if \(removed > limit\) throw new RetentionLimitError\(limit, removed\);/, ''),
    ],
    [
      'a second table deleted from',
      mutate(
        /DELETE FROM "outbox_events"\n/,
        'DELETE FROM "refresh_tokens" WHERE "id" IS NOT NULL;\n        DELETE FROM "outbox_events"\n',
      ),
    ],
    [
      'a TRUNCATE added to a SET statement',
      mutate(/"SET LOCAL lock_timeout = '5s'"/, `"TRUNCATE x; SET LOCAL lock_timeout = '5s'"`),
    ],
    [
      'a lower-case delete of another table',
      mutate(/$/, '\nconst x = `delete from "audit_logs"`;'),
    ],
    [
      'an organization filter added',
      mutate(
        /"outbox_events"\."completedAt" < \$\{cutoff\}::timestamptz`;/,
        '"outbox_events"."completedAt" < ${cutoff}::timestamptz AND "organizationId" IS NOT NULL`;',
      ),
    ],
    [
      'row data returned',
      mutate(
        /"outbox_events"\."completedAt" < \$\{cutoff\}::timestamptz`;/,
        '"outbox_events"."completedAt" < ${cutoff}::timestamptz RETURNING "payload"`;',
      ),
    ],
  ];

  it.each(loosened)('flags: %s', (_name, edit) => {
    const text = edit(prune);
    expect(text).not.toBe(prune); // the sample really changed the approved file
    expect(pruneFileViolations(text)).not.toEqual([]);
  });

  it('the raw-SQL extractor sees a statement with a quote inside it (the S1 version skipped these)', () => {
    expect(unsafeSql(`await tx.$executeRawUnsafe("DELETE FROM x WHERE a = 'b'");`)).toEqual([
      "DELETE FROM x WHERE a = 'b'",
    ]);
    expect(unsafeSql("await tx.$executeRawUnsafe('SET LOCAL x = 1');")).toEqual([
      'SET LOCAL x = 1',
    ]);
  });

  it('accepts the approved file unchanged', () => {
    expect(pruneFileViolations(prune)).toEqual([]);
  });
});

/**
 * Regression tests for the guard's SQL scanning (audit of S1, defect D4): it used to match upper-case
 * SQL only, so `delete from x` in a lower-case query passed. Each sample below MUST be flagged.
 */
describe('the guard recognizes data-changing SQL in any letter case', () => {
  const dangerous = [
    'DELETE FROM "outbox_events"',
    'delete from "outbox_events"',
    'Delete From "outbox_events"',
    'WITH d AS (delete from "outbox_events" returning 1) SELECT 1',
    'with d as (DELETE from x returning 1) select 1',
    'update "outbox_events" set "status" = 1',
    'truncate table "outbox_events"',
    'insert into "audit_logs" values (1)',
    'drop table x',
    'alter table x add column y int',
    'create table x (a int)',
    'grant all on x to y',
    'copy x from stdin',
    'select pg_advisory_lock(1); lock table x',
  ];

  it.each(dangerous)('flags %p when it sits in a template literal', (sql) => {
    expect(forbiddenSql('const r = await tx.$queryRaw`' + sql + '`;')).not.toEqual([]);
  });

  it.each(dangerous)('flags %p when it sits in a quoted string', (sql) => {
    expect(forbiddenSql(`await tx.$executeRawUnsafe('${sql.replace(/'/g, '')}');`)).not.toEqual([]);
    expect(forbiddenSql(`await tx.$executeRawUnsafe("${sql.replace(/"/g, '')}");`)).not.toEqual([]);
  });

  it('does not flag harmless text, comments, or words that merely contain a keyword', () => {
    const ok = [
      'const a = `SELECT count(*) FROM "outbox_events" WHERE "status" = \'COMPLETED\'`;',
      'log(`retention ${mode} completed: deleted ${n}`);',
      '// delete from x is only mentioned in a comment',
      '/* update "x" in a block comment */',
      "const reason = 'deletion is switched off';",
      "const s = 'updated, created, copied and dropped are other words';",
      "const name = 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY';",
    ];
    for (const sample of ok) expect(forbiddenSql(sample)).toEqual([]);
  });

  it('flags write calls in any spelling and keeps allowing the audit entry only', () => {
    expect(writeCalls('await this.prisma.outboxEvent.deleteMany({})')).not.toEqual([]);
    expect(writeCalls('await tx.refreshToken.update({})')).not.toEqual([]);
    expect(writeCalls('await this.prisma.auditLog.create({})')).toEqual([]);
  });
});
