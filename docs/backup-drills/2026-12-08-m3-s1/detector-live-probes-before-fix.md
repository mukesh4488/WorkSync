# Live probes of the backup/restore detector (S1 audit, 2026-12-08, BEFORE the correction)

Kept as evidence. These were typed by hand during the read-only audit, against the throw-away local test database
`worksync_test` (PostgreSQL 16.15, Ubuntu build, not the production image). The output below is copied from the
terminal of that session, not re-run; the shell snippets were not saved as files. The corrected detector is proven
by the end-to-end tests (`e2e-after-audit-fixes-run2.log`), which start the same real programs.

## 1. Real programs, same role: detected

`pg_dump` and `pg_restore` were started with the backup tool's flags and environment (`apps/backup/src/postgres.ts`:
`--format=custom --no-owner --no-acl --lock-wait-timeout=60000`; `--single-transaction --exit-on-error --no-owner
--no-acl --data-only --dbname=...`; environment `PATH`, `PG*` variables only, no `PGAPPNAME`). A second session held
`LOCK TABLE workflow_executions IN ACCESS EXCLUSIVE MODE`, so the program's session stayed open. The detector query
of the first version ran as the same (superuser) role:

```
== A. REAL pg_dump
detector (same role): 1 | 0 | pg_dump,psql          (tools | unreadable | application names seen)
8636 | pg_dump | active | Lock | LOCK TABLE public._prisma_migrations, public.users, public.r...
pg_dump exit=0
== B. REAL pg_restore, data-only archive of an empty table (1352 bytes)
detector (same role): 1 | 0 | pg_restore,psql
8650 | pg_restore | active | Lock | COPY public.workflow_executions (id, "organizationId", "work...
pg_restore exit=0
== rows after: wf_exec=0 users=7                      (before: wf_exec=0 users=7)
```

## 2. A role that cannot inspect other roles: the FAILURE (first version of the detector)

A temporary login role `retention_audit_probe` (not superuser, not a member of `pg_read_all_stats`) ran the
first version of the detector while a real `pg_dump` of another role was running:

```
== a REAL pg_dump (owned by role worksync) is running; detector run AS THE PROBE ROLE:
0 | 0 |                                                  <- "clear": WRONG
```

Why (same moment, without the `backend_type` filter):

```
== as superuser, the truth:
8759 | worksync | worksync_test | client backend | psql
8762 | worksync | worksync_test | client backend | pg_dump
== as the NON-superuser probe role, no filters:
3069 |           |               |                |        (background processes: no role, no database)
...
8759 | worksync | worksync_test |                | psql        <- backend_type EMPTY
8762 | worksync | worksync_test |                | pg_dump     <- backend_type EMPTY, application_name VISIBLE
```

The assumption "an unreadable session has a NULL application name" was wrong: the application name is visible, the
backend type and state are not. The filter `backend_type = 'client backend'` removed exactly those sessions.

Clean-up of that probe: the first `DROP ROLE` failed (`privileges for database worksync_test` still granted); the
grant was revoked and the role dropped on the second attempt; `pg_roles` then showed 0 rows for it.

## 3. The transaction the service opens (`transaction-probe.cjs.txt`)

```
{"iso":"repeatable read","ro":"on","st":"30s","tz0":"Etc/UTC",
 "utc":"2026-11-08T12:00:00.000Z","kolkata":"2026-11-08T12:00:00.000Z",...}
```

`SHOW transaction_isolation`, `transaction_read_only` and `statement_timeout` inside the service's transaction, and a
Date parameter compared correctly even with `SET LOCAL TIME ZONE 'Asia/Kolkata'`.

## What was NOT verified

The `postgres:16-alpine` image used by the stack (no Docker was used); PostgreSQL other than 16.15; an autovacuum
worker as seen by a restricted role (rows without a role are not counted: not exercised); a pooler, a `PGAPPNAME`
override or a `psql` restore (the detector recognizes names only).
