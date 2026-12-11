# M3 step S2: completed outbox pruning (2026-12-08)

Design: ADR-041 ("S2"), ADR-037, ADR-040 (fencing). Built on S1 (the read-only dry run); S1 was not rewritten. Nothing is
committed, staged or pushed. **No real `apply` was run against existing data.** Every deleting test ran in the
disposable database `worksync_test` (its `beforeAll` refuses any other database name).

## What S2 does

- `RetentionService.run('apply')` deletes `COMPLETED` outbox rows whose `completedAt` is strictly older than 30 days
  (a row exactly 30 days old stays). `PENDING`, `DISPATCHED`, `PROCESSING` and `FAILED` rows are never selected.
- The cutoff comes from the database clock, read once per run (`clock_timestamp()` minus 30 x 24 h).
- Batches of at most 1,000 rows; at most 10,000 rows per run (the plan's outbox share; the refresh-token share is unused
  until S3). Neither limit can be exceeded.
- Dry run stays the default. Deletion needs `RETENTION_DELETE_ENABLED=true` (default `false`; any other value is
  refused at start-up).
- Fail closed: a `started` audit entry (counts and limits only) is written **before** the first delete; if that write
  fails, nothing is deleted. A final audit entry follows; a failure in the middle of a run is audited as `failed`.
- The S1 coordination detector gates the run (busy or unknown means `skipped`) and is read again before every batch
  after the first (`stopped`).
- Selection is by status and age only: no organization column, user id or payload is read or written; audit entries
  hold no organization and no actor.
- Not in S2: refresh-token pruning (S3), any schedule, timer, route or command (S4; **nothing calls `apply`**),
  backup-file pruning, the backup advisory-lock coordination (moved to S4).

## Files

New: `apps/api/src/retention/outbox-prune.ts` (the only delete statement), `outbox-prune.spec.ts`,
`retention-deletion-guard.spec.ts` (replaces S1's `retention-no-deletion.spec.ts`),
`apps/api/test/retention-apply.e2e-spec.ts`.
Changed: `retention.service.ts`, `retention-policy.ts` (+ spec), `retention.config.ts`, `config/env.ts` (+ spec),
`.env.example`, the S1 e2e file (one test title), `docs/DECISIONS.md`, `IMPLEMENTATION_STATUS.md`, `SETUP_GUIDE.md`,
`PROJECT_ROADMAP.md`, `ARCHITECTURE.md`.

## A defect found by the tests: the limit was ignored (`limit-defect/`)

The first draft used `DELETE ... WHERE id IN (SELECT id ... LIMIT n FOR UPDATE SKIP LOCKED)`. The first e2e run
(`e2e-apply-run1-FAILED-limit-not-honoured.log`, 11 of 42 failed) showed `LIMIT 5` deleting all 12 rows. Cause
(`limit-repro.sql/.log`, `repro-prisma.log`): on a table without statistics PostgreSQL chose a Nested Loop Semi Join
that ran the subquery again for every row, each run picking and locking different rows. `forced-plans.log` reproduces
it by forcing the plan. Fix: `WITH picked AS MATERIALIZED (...)` (evaluated once whatever the plan) **and** a runtime
check inside the transaction: a statement that reports more removed rows than its limit is rolled back and fails
(`RetentionLimitError`). A deterministic e2e test forces nested loops and still gets exactly the limit.
Run 2 (`e2e-apply-run2-FAILED-test-expectation-50.log`) failed because of a wrong expectation in my test (1000 where
50 rows remained); the test was fixed, the log kept. The first draft is kept as `outbox-prune.first-draft.ts.txt`.

## Index decision: none (`query-plans/`)

PostgreSQL 16.15 local, 2.4 million synthetic outbox rows (`load*.sql`, `load.log`), plans with `EXPLAIN (ANALYZE)`.

- The count of eligible rows (S1's read-only transaction) is a parallel sequential scan, about 150 to 250 ms.
- The final delete statement, 1,000 rows: 6.7 ms (backlog, statistics present), 172 ms (backlog, no statistics),
  63 ms (steady state, statistics present).
- A candidate partial index on `completedAt` (named `outbox_events_completedAt_candidate_idx`; the `CREATE INDEX` statement was typed inline and is not saved as a file, only its output `candidate-index-create.log`; 27 MB of 321 MB for all indexes at that size) did not
  change the count plan (still a sequential scan, because most rows are `COMPLETED`), and the 100,000-row completion
  update cost 2.42 s without it and 2.35 s with it (`writecost-*.log`; single run each, so no write-cost difference is
  claimed either way).
- Conclusion: no evidence that an index is needed; none was added. Revisit above roughly 10 million rows, or if the
  count dominates a scheduled run.

## Test results (unmutated final tree)

| What                                                                     | Result                                                                                                                             | Log                               |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `npx jest src/retention src/config` (4 suites)                           | 145 passed, exit 0                                                                                                                 | `final-unit-retention-config.log` |
| `npm run test:e2e -- retention` (2 suites, real PostgreSQL)              | 85 passed (39 S1 + 46 S2), exit 0                                                                                                  | `final-e2e-retention.log`         |
| `npm run test:all` (typecheck, lint, format, build, all suites, browser) | exit 0, 15:25:20 to 15:40:31: API unit 439 (33 suites), web 341, collaboration 49, backup 82, API e2e 1219 (51 suites), browser 67 | `testall-final.log`               |

The 46 new e2e tests cover: the switch; which rows go (status filter, strict 30-day boundary, a COMPLETED row without a
completion time is kept); batch and run caps (including a forced nested-loop plan); dry-run writing nothing; audit
(started-before-delete, fail closed, counts only, no payload, no user id); database-clock cutoff; tenant isolation
(rows of every organization treated by age and status only); coordination (busy, unknown, between batches); fencing
and delivery semantics (a `COMPLETED` row is final; non-final rows are untouched); the index check.

## Mutation checks

Pass 1 (26 mutants, `mutations/`) found weaknesses in my own tests, which were fixed and the affected mutants run
again as pass 2 (10 mutants, `mutations-pass2/`). Every mutant run restored its file; the hashes are in
`SHA256-restore-record.txt` of each directory (all `restored-identical`), and the files were compared again against the
state before pass 2 (identical). A mutant was applied to the source file only, one at a time. Each cell is the
`Tests:` line of the side that ran (unit then e2e when both ran).

Pass 1 weaknesses fixed: the guard suite failed to load under some mutants (so "caught" meant nothing); old-form SQL
was not caught by e2e because statistics were present; some mutants were lazy Prisma promises that never executed;
one mutant hung. These are reported as such, not counted as kills.

Pass 2 (kill = at least one assertion failure, not a load failure):

| Mutant                                              | Unit            | E2E           |
| --------------------------------------------------- | --------------- | ------------- |
| p2-m01 status filter removed (both places)          | 4 failed / 145  | not run       |
| p2-m02 status filter removed (selection only)       | 4 failed / 145  | not run       |
| p2-m03 cutoff made non-strict (both places)         | 6 failed / 145  | not run       |
| p2-m07 SKIP LOCKED removed                          | 3 failed / 145  | not run       |
| p2-m08 MATERIALIZED removed                         | 4 failed / 145  | not run       |
| p2-m10 original defect (old form, no runtime check) | 14 failed / 145 | 1 failed / 85 |
| p2-m11 tenant-scoped delete                         | 5 failed / 145  | not run       |
| p2-m21 refresh tokens deleted too                   | 2 failed / 145  | 2 failed / 85 |
| p2-m22 other-table SQL added                        | 2 failed / 145  | **85 passed** |
| p2-m23 `nextBatchLimit` ignores rows already used   | 4 failed / 145  | 1 failed / 85 |

Pass 1 results that stand (behaviour-level kills, e2e side, from `mutations/`): m04 date condition removed from the
selection (4 failed of 84), m06 LIMIT removed (12 of 84), m09 runtime check removed (1 of 84), m11 tenant-scoped
delete (24 of 84), m12 switch ignored (5), m13 `started` entry not written (7), m14 batch ignores remaining
allowance (2), m15 allowance ignores the plan cap (3), m16 no detector between batches (3), m17 skip-when-busy removed
(3), m18 application clock for the cutoff (1 unit, 3 e2e), m19 final-audit failure swallowed (1), m20 mid-run
failure not audited (3), m24 env default `true` (1 unit), m25 config enables on anything but `false` (1), m26 timer
added (1 unit). Their baseline: `00-baseline-unmutated.log` (145 unit, 84 e2e at that time, both exit 0).

Honest notes on the table:

- **Guard-only (the behaviour is identical, so only the source guard can see them):** m05 (the DELETE's own re-check
  of status and age removed) and m08 (MATERIALIZED removed; e2e still passes because the runtime check and the
  planner's choice keep the result right). The guard test fails for both, as intended; the e2e side does not.
- **p2-m22 is caught by the unit guard only:** adding a `DELETE` of `notifications` is not asserted by any e2e test
  (e2e 85/85 pass), because e2e tests check the outbox and the audit table, not every other table.
- Pass-1 results for m01 to m03, m07, m08 and m10 were not trusted (see the weaknesses above); pass 2 replaces them.

## Limits (what is not shown)

- No real `apply` run against existing data (instruction); synthetic plan data, PostgreSQL 16.15 local only, not the
  `postgres:16-alpine` image.
- Two concurrent `apply` runs are not prevented until the S4 advisory lock; **deletion must not be enabled in a
  deployment before it exists.** `SKIP LOCKED` keeps two runs from deleting the same row.
- Nothing calls `apply` (no entry point yet).
- The DELETE's repeated status and age condition is enforced only by the source guard (m05).
- The detector keeps S1's limits (names only, sampled).
- A deleted row can only come back from a backup.
- No test runs retention against a live multi-worker system; the fencing argument is by status: every worker write
  requires `PENDING`, `DISPATCHED` or `PROCESSING`, so a `COMPLETED` row is never touched again.
- Mutation testing shows these tests fail for these 36 changes; it does not prove no other defect exists.
