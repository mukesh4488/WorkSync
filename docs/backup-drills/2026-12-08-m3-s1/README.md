# M3 step S1: retention policy, dry run, audit entry (2026-12-08)

Design: ADR-041 (`docs/DECISIONS.md`). This step contains **no deletion**: no delete code, no switch that enables
deletion, no scheduler, no route, no schema change, and no change to the backup tool or to any M2 behaviour.

## What was verified

- `testall.log`: `npm run test:all`, 13:20:20 to 13:34:21 UTC, **exit 0**. API unit 355 (32 suites), web 341,
  collaboration 49, backup 82, API end-to-end 1158 (50 suites), browser 67. The errors printed inside the log
  (`retention dry-run failed`, `cannot execute DELETE in a read-only transaction`, the blocked audit entry) are the
  tests provoking those failures on purpose.
- New: 49 API unit tests and 24 API end-to-end tests (real PostgreSQL), listed in `docs/IMPLEMENTATION_STATUS.md`.
- The sandbox's PostgreSQL and Redis had stopped (container restart) and were started again before the tests; no Docker
  resource, ATLAS or ATLAS Compose project was touched.

## Mutation checks (`mutations/`)

For each mutation the source was changed on purpose, the relevant tests were run, and the original was restored
(`service.sha256.before` = `sha256.after-all` for `retention.service.ts`; `policy.sha256.before` = `sha256.after-all`
for `retention-policy.ts`). Every mutation made at least one test fail (log exit code 1 in each file).

| Mutation                                              | Tests | Result   |
| ----------------------------------------------------- | ----- | -------- |
| SQL: `completedAt <` made `<=`                        | e2e   | 2 failed |
| SQL: status filter `COMPLETED` removed                | e2e   | 3 failed |
| SQL: a null `completedAt` counted as eligible         | e2e   | 2 failed |
| SQL: `NOT EXISTS` (family check) turned into `EXISTS` | e2e   | 4 failed |
| `SET TRANSACTION … READ ONLY` removed                 | e2e   | 1 failed |
| audit failure swallowed instead of thrown             | e2e   | 1 failed |
| database clock replaced by the application clock      | e2e   | 1 failed |
| policy: outbox boundary `<` made `<=`                 | unit  | 1 failed |
| policy: a null `completedAt` allowed                  | unit  | 1 failed |
| policy: family rule `every` made `some`               | unit  | 3 failed |
| policy: run cap removed for the second table          | unit  | 3 failed |

The first attempt at the unit mutation "null allowed" did not compile (0 tests ran); it was repeated with a valid
mutation. Its failed attempt's log was replaced, not kept.

## Not run / limits

- The detector against a real `pg_dump` or `pg_restore` process: the tests open sessions that carry those application
  names. A session of another database role (the "unreadable" path) is covered by a unit test of the rule only: **NOT RUN**
  against a second role.
- No large table, so no query-plan analysis; ADR-041 leaves the outbox index decision to S2.
- The "environment cannot enable deletion" test only shows that no such variable is read.
- `run('apply')` is refused in S1; nothing in the application calls the service.

# Audit corrections D1 to D5 (2026-12-08, after the read-only audit of S1)

Everything above describes S1 as first built and is kept unchanged. The audit found five points; see ADR-041,
"Audit of S1 and its corrections". Still no deletion, no scheduler, no route, no schema change, no change to the backup tool.

| File                                                 | What it is                                                                                                                                                                                                        |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `detector-live-probes-before-fix.md`                 | the hand-run probes of the audit with REAL `pg_dump` and `pg_restore`, including the one that FAILED (a restricted role saw "clear" during a real dump)                                                           |
| `transaction-probe.cjs.txt`                          | the script that showed `repeatable read`, `read only on`, `30s` inside the service's own transaction                                                                                                              |
| `pre-audit-fix/`                                     | the sources and tests of S1 as they were before the corrections (`*.txt`, with `SHA256SUMS`)                                                                                                                      |
| `e2e-after-audit-fixes-run1.log`, `...-run2.log`     | the retention e2e spec after the corrections: run 1 = 38 tests, run 2 = 39 tests (a real-tool test for the restricted role was added after run 1); both exit 0                                                    |
| `testall-after-audit-fixes-attempt1-FAILED-lint.log` | `npm run test:all` attempt 1: **failed at lint** (my new unit test used a comma expression); kept                                                                                                                 |
| `testall-after-audit-fixes-attempt2.log`             | attempt 2: **exit 0**, 13:58 to 14:13 UTC: API unit 395 (32 suites), web 341, collaboration 49, backup 82, API e2e 1173 (50 suites), browser 67                                                                   |
| `mutations-2/`                                       | 13 mutations of the corrected behaviour (each log ends with `exit=1`, each makes at least one test fail), the three clean-up proofs, and `SHA256-restore-record.txt` (every mutated file restored byte-identical) |

What the corrected tests do that the first version could not:

- **D1:** the e2e spec creates a temporary non-superuser role (`retention_e2e_probe`), runs the real service as that role, and checks
  that a `pg_dump` or `pg_restore` session of another role is "busy", that another role's session it cannot inspect is "unknown"
  (never "clear"), and that with `pg_read_all_stats` it sees everything. The role and all its grants are removed in `afterAll` even when
  a test fails (proof: `mutations-2/cleanup-a-*`), the suite fails if the role is still there afterwards (`cleanup-b-*`), and a leftover
  of a killed run is removed at the next start (`cleanup-c-*`). Two more tests start the REAL `pg_dump` and `pg_restore` with the backup
  tool's flags and environment (held open by a table lock) and require "busy" from the superuser service and from the restricted role.
- **D2:** planning tests for whole families, oversized families, deferred families, the shared cap and batch packing; e2e tests that
  report them from real rows. **The deletion of a family is not tested because nothing is deleted in S1; its atomicity is proven in S3.**
- **D3:** the transaction's settings and one snapshot are asserted inside the service's own transaction.
- **D4:** the source guard is case-insensitive and has its own regression tests.

Limits that remain: the detector was verified on the local PostgreSQL 16.15 only (not on the `postgres:16-alpine` image, no Docker was
used); an autovacuum worker as seen by a restricted role was not exercised; it recognizes names only (see ADR-041, consequence 3); the
two real-tool tests are skipped, and reported as skipped, where `pg_dump` and `pg_restore` are not installed.
