# Final verification of M2 (2026-12-07): Redis restart, several workers, PostgreSQL entrypoint

> **Update (fifth review):** the second effect of a frozen worker that this report documents as "at least once" (test 5 below, the limitation list) was closed afterwards by a fencing token; see `../2026-12-07-fencing/README.md`. This report is kept unchanged as the evidence of the state it describes.

Nothing here changed application behaviour. The only code written is test code and drill scripts. Earlier
evidence (`../2026-12-07-m2*`, `../2026-12-07-m3-followup/`) is untouched.

## 1. Real Redis restart on the production Compose stack

`redis-restart/redis-restart-drill.sh` brings up all seven services of `docker-compose.prod.yml` (project
`wsm3rr`, images tag `m3`, throw-away volumes, generated secrets in `/tmp`, never in the repository) and works
through its HTTP interface. Redis is the production service (`redis:7-alpine`, password, append-only file,
`appendfsync everysec`, volume `redis_data`). Each phase queues tasks, assignments (notifications), signed
GitHub "pull request merged" deliveries and a workflow (`task.created` → add a comment), and records the
durable state of every outbox row together with what Redis says about its job (`states-*.json`), and the
effects (`effects-*.json`).

| Phase | What was done                                                                                         | Result                                                                                                           |
| ----- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| A     | Normal operation, worker running                                                                      | 18 rows `COMPLETED`                                                                                              |
| B     | Worker stopped, 12 messages handed to Redis (`DISPATCHED`, `waiting`), `docker compose restart redis` | **All 12 jobs survived** (append-only file); the worker finished them                                            |
| C     | Worker stopped, 12 more handed over, Redis stopped, **data volume deleted**, Redis started empty      | **All 12 jobs lost** and **all completed-job records lost**; the database still says `DISPATCHED`                |
| D     | 12 more handed over, `docker compose kill -s KILL redis` at once, restart                             | 12 survived, 0 lost in this run (see limitations)                                                                |
| end   | Worker started                                                                                        | recovery re-queued the 12 lost messages (one log line, 647 s after start, i.e. 10 min rule); everything finished |

Final state (`run/result.txt`, **ALL CHECKS PASSED**): 84 outbox rows, all `COMPLETED`, none `PROCESSING` or
`FAILED`, none with a lease, **every row started exactly once (attempts 1 for all 84)**; the rows completed
in A and B have the same `attempts` and `completedAt` at the end (they were not run again, although Redis had
forgotten their jobs); 12 tasks, **12 notifications**, 12 GitHub events `PROCESSED`, 12 pull-request links,
**12 workflow executions `SUCCEEDED`, 12 automation comments**: one effect per cause. No deadlock text in the
worker log or the PostgreSQL log (0 lines).

Evidence is in `redis-restart/run/`. `run-attempt1-workflow-left-disabled/` is the first complete run, kept
on purpose: everything passed except the two workflow checks, because the drill's own driver had created the
workflow switched off (workflows are created disabled). That was a mistake in the test harness, not in the
product; the driver now enables the workflow and the run above is the repeat. An earlier harness mistake
(the inspection tool used BullMQ's default queue prefix `bull` instead of `worksync`, so it reported finished
jobs as missing) was found and fixed before these runs.

## 2. Several worker processes on one PostgreSQL and one Redis

`apps/api/test/outbox-multiworker.e2e-spec.ts` (6 tests, separate operating-system processes started from
`apps/api/test/fixtures/outbox-worker-process.ts`, real PostgreSQL and Redis; each handler writes start,
effect and end into a log table):

1. **Simultaneous claims** (3 processes, 150 messages, a start file releases them together): exactly one winner
   per message; while leases are live nobody wins a second time; after the leases expire exactly one wins
   again (attempts 2).
2. **Several workers draining a backlog with lease renewal** (3 processes, 60 messages, handler time 2.5 s
   longer than the 2 s lease): each message has exactly one start, one effect and one end; attempts 1; a
   sampler never sees a `PROCESSING` row with an expired lease; real parallelism above 5; all three workers
   did work.
3. **One of three workers killed (SIGKILL) mid-handler:** its messages are finished by the others, exactly one
   effect each, the later run starts after the kill (never two at once).
4. **All workers killed, a new set started:** everything completes once.
5. **A frozen worker (SIGSTOP) while another is active:** the live lease keeps the other away, then it takes
   over (attempts 2); after SIGCONT the frozen process's late run **does make a second effect**
   (documented at-least-once case) but cannot change the `COMPLETED` record (same `completedAt`).
6. **No deadlock** in the PostgreSQL log for the whole run; no `PROCESSING` rows left.

Plus `outbox-recovery.e2e-spec.ts` (23 tests) unchanged and passing.

## 3. PostgreSQL entrypoint with `su-exec`

`entrypoint-compare.sh` runs the same battery on the upstream pinned image and `worksync/postgres:m3`
(`entrypoint-comparison.txt`). The official `docker-entrypoint.sh` is byte-identical (same sha256); results
are identical for: privilege drop (PID 1 uid/gid 70, no capabilities, umask 077, HOME and PGDATA), init
scripts run as the right user, ownership and mode of `PGDATA` (postgres:postgres 700, no foreign-owned entries),
no root-owned postgres process, `docker stop` (exit 0, "fast shutdown", about 0.2 s), SIGTERM and SIGQUIT
reaching PostgreSQL, restart on the same volume, command-line arguments, password file, and non-postgres
commands being run as given. **One difference:** supplementary groups of PID 1 are `70 70` (su-exec)
instead of `70` (gosu): a duplicate of the same group, no extra privilege.

## Full suite

`npm run test:all` (typecheck, lint, format check, build, unit, API end-to-end, browser): **exit 0**. API unit
306, web 341, collaboration 49, backup 82, API end-to-end **1119** (48 suites; 1113 before plus the 6 new
multi-worker tests), browser journeys 67. Two earlier attempts of the same command failed and were fixed, not
skipped: (1) ESLint rejected the drill's stand-alone `.cjs` scripts (`eslint.config.mjs` now ignores
`docs/backup-drills/**/*.cjs`; they are evidence tooling, not product code); (2) in the first full run the
first multi-worker test failed because it assumed a 2 s lease was still live at the second race, which a busy
machine invalidated (135 "winners" were legitimate claims of expired leases, not a race bug). The race now uses
a 10-minute lease and the test expires the leases itself. No PostgreSQL deadlock was logged during any of the
runs (the 12 older lines in the machine's log date from 4 and 5 December).

## Limitations (not tested, or not deterministic)

- Redis loses at most about one second of writes with `appendfsync everysec`. Phase D (kill -9 right after a
  hand-over) lost nothing in this run; it can lose the last second in another run. That case is covered by the
  same recovery as C (the row stays `DISPATCHED`), but this run did not show it happening.
- Recovery of lost jobs is by design delayed: a hand-over is only treated as lost after 10 minutes (647 s
  were measured).
- The frozen-worker case (test 5) shows a second effect for the same message. It is the documented at-least-once
  behaviour; effects that must not double are protected by their own idempotency (notification and GitHub
  event de-duplication, workflow execution uniqueness), which the Redis drill confirms for the cases it
  produced, not for every possible interleaving.
- One worker host only; no real multi-host deployment, no network partition between a worker and
  PostgreSQL or Redis, no PostgreSQL failover.
- One run of the Redis drill passed in full (plus the first run with the harness mistake described above).
- The first run of the multi-worker kill test failed once in about 16 runs (that run overlapped with the Redis drill) (a test
  assertion measured B's messages after the kill instead of before, so a slow machine could let leases run out
  first). The assertion was rewritten; it then passed every run (3 of the whole spec, plus the full suite below); the earlier version also passed 5 of 5 runs under artificial CPU load, so the failure was not reproduced. The failure's
  log was not kept, so that explanation is a likely cause, not a proven one.
