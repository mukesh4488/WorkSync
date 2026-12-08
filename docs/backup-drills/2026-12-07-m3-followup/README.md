# Phase 16 M2, third follow-up (2026-12-07): `su-exec`, durable outbox recovery, final verification

Everything here was run on 2026-12-07. Nothing was committed. Earlier evidence (`../2026-12-07-m2/`, `../2026-12-07-m2-followup/`)
is unchanged.

## 1. `gosu` replaced by `su-exec` in the production PostgreSQL image

- `infrastructure/docker/Dockerfile`: target `postgres-base` (pinned `postgres:16-alpine` digest, unchanged, plus the six OS package
  floors) is the base of two targets: `postgres` (adds `su-exec`, removes the Go `gosu` in one layer and links `gosu` and `su-exec` to
  `/sbin/su-exec` in the next) and `backup` (unchanged: it does not get `su-exec`; it deletes everything but the three client tools).
- `su-exec-verify.txt`: run on the image the production Compose file builds (`worksync/postgres:m3`): PostgreSQL 16.16; PID 1 is
  `postgres` with uid/gid 70; the data directory and every file in it belong to `postgres` (mode 700); `docker stop` gives a fast
  shutdown and exit code 0 in 0.18 s; a restart on the same volume says "database system was shut down" and keeps the rows;
  `docker kill -s INT` reaches PostgreSQL; `kill -9` of the container is followed by automatic recovery with the data intact; a
  fresh data directory is initialised (it ran as `postgres`).
- `drill/`: the complete restore drill on the production Compose build of all images (build 86 s with cached layers): **29 passed, 0
  failed**: database start-up on the new image, 15 migrations found by the migration job, journeys through the deployed stack,
  backup, refusals, restore into an empty stack, application login/data/attachment, an 856 MB (3,000,000-row) database restored
  identically, and the secret-leak checks. Timings (sandbox, relative): restore command 1.7 s; empty volumes to a verified application
  50.1 s; 856 MB backup 22.1 s and restore 19.5 s.
- Scan: `docs/scan-reports/2026-12-07-m2-backup-image/gate-final-m3.txt`: all seven images 0 high and 0 critical in libraries **and**
  in OS packages; the existing gate exits **0**. Nothing is suppressed or ignored.

## 2. Durable outbox state and recovery (ADR-040)

The heuristic fix of the second follow-up (re-queue `DISPATCHED` rows with `attempts = 0` or an error) was replaced, because it could
not recover a first attempt that died half-way and could not tell a running retry from a lost one. The design (states, claim with a
lease, heartbeat, recovery that asks Redis, guarantees and the unavoidable at-least-once cases) is in ADR-040.

- **Migration** (`packages/database/prisma/migrations/20261208100000_outbox_processing_state`, `…100100_outbox_backfill_completed`):
  `PROCESSING` and `COMPLETED` statuses; `lockedBy`, `leaseUntil`, `completedAt`; the old finished rows become `COMPLETED`.
  `migration-check.txt`: applied on a scratch database with five legacy rows (finished, never started, failed with error, `FAILED`,
  `PENDING`): only the finished one changed; `prisma migrate diff` between the migrated database and `schema.prisma` reports no difference.
- **Tests**: `apps/api/test/outbox-recovery.e2e-spec.ts`, **23 tests**, a real PostgreSQL and Redis, plus a separate worker process
  (`apps/api/test/fixtures/outbox-worker-process.ts`) that is killed with `SIGKILL` while its handler runs. They cover: the states as
  they change (lease renewed while running); a first attempt interrupted halfway (Redis intact, and Redis lost at the same moment); a
  retry interrupted during execution; Redis loss before execution; Redis loss while a retry waits; Redis loss after successful
  processing (nothing repeated, with and without Redis data, and a stray late delivery does no work); a job still in Redis not
  duplicated (backlog, waiting retry); a finished Redis record for work the database says is unfinished is replaced; a handler
  executing while Redis disappears (not duplicated; a failure during the loss is recovered from the row; a handler that outlives its
  lease runs twice but cannot overwrite the result); recovery after Redis and worker restart (three messages; Redis unreachable during
  recovery changes nothing); bounds (PENDING untouched, 7-day window, 15-starts limit → FAILED); and the real handlers for
  **notifications, GitHub events and workflow executions** showing one effect after a forced second run.
- **The guards matter** (each removed in turn, test failed, original restored and verified identical):
  recovery selecting `PROCESSING` rows whatever their lease → "is not queued again while it keeps its lease" failed (2 runs instead of
  1); the claim running `COMPLETED` messages → "a late duplicate delivery of a COMPLETED message does no work" failed; recovery not
  removing finished Redis records → "a finished record that Redis keeps … is replaced" failed.
- The existing queue and worker suites asserted `DISPATCHED` as the end state of a handled message; they now assert `COMPLETED`
  (queue, task-events-worker, workflow-engine-worker, workflow-runner-worker). No other expectation was changed.

**Not tested:** a Redis server crash with a real container restart (the loss is simulated by deleting the queue's keys: to the
application the same); a worker frozen by a real `SIGSTOP` for longer than the lease (simulated by taking the lease away); a
multi-worker deployment (the stack runs one worker).
