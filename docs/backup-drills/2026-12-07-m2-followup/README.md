# Phase 16 M2, follow-ups after the first and second reviews (2026-12-07)

Sections 1 to 3 answer the first review; "Second follow-up" at the end records the Redis fix, the database image and the health rule.
Everything here was run on 2026-12-07; nothing was committed.

## 1. Backup image vulnerabilities: fixed

14 high findings (busybox, OpenSSL, libxml2) → **0 findings of any severity** after rebuilding. The packages, CVEs, fixed versions, the
reachability of each, what was changed and its limits are in `docs/scan-reports/2026-12-07-m2-backup-image/README.md`.
The complete restore drill was **repeated on the rebuilt image**: `drill-rerun/` (29 checks passed, 0 failed; restore command 1.2 s,
empty volumes to a verified application 44.9 s, 856 MB scale restore 13.5 s, against 1.4 s, 46.4 s and 15.7 s the first time).
The original evidence in `../2026-12-07-m2/` is unchanged.

## 2. The 24-hour recovery point

**What "24 h plus backup duration" means.** A backup holds the data as of when it _started_ (the database is dumped first). It becomes a
usable recovery point only when it _finishes_ (the manifest is written last). If the host or the database is lost, you recover the newest
_finished_ backup. The worst moment is just before the next backup finishes: its predecessor started 24 h earlier, and the next one
has taken its duration D to finish, so the data you would lose is **24 h + D**.

**Is 24 h guaranteed?** No, and it should not be described as such. It holds in normal operation. It is **exceeded by the whole length
of any failure**: destination unavailable, backup service down, source database unreachable, host down. Measured with the real daemon
logic on a simulated clock (`apps/backup/src/daemon.spec.ts`, 80 tests in the suite):

| Scenario (simulated, 20-minute backups unless stated)                                         | Worst age of the newest finished backup                       |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 60 days of normal operation                                                                   | 24 h 20 min (= 24 h + D)                                      |
| 30 days with 2.5-hour backups                                                                 | 26 h 30 min                                                   |
| Offsite storage down 2026-12-10 02:00 → 12-11 08:00 (30 h); 23 failed attempts, then it works | **55 h** (at 09:30 on the 11th)                               |
| Down for 4 days                                                                               | more than 5 days; one catch-up backup, not one per missed day |

The outage case is "last good backup, plus the outage, plus the remainder of the failed attempt and the retry wait" (a failed attempt
takes its own time, then the daemon waits `BACKUP_RETRY_MINUTES`, 60). Until storage returns **nothing can be done by the tool**; the
point is to know quickly.

**What happens when backups keep failing.** The service logs every failure with its reason, keeps the previous backups untouched, and
retries every hour for as long as it runs (it never gives up and never exits for a failure). When the cause is fixed, the next retry
makes one backup.

**Can an operator tell?** Two existing mechanisms, now consistent (before: `status` used 26 h, the health check 30 h, and the health
check measured from the _end_ of a run):

- `status` exits 1 when the newest finished backup (asked of the destination itself) is older than `BACKUP_MAX_AGE_HOURS` (26 by default;
  `--max-age-hours` overrides). It also notices a backup service that is not running at all.
- The container health check uses the same limit and the same starting point, so `docker compose ps` shows `unhealthy` about two hours
  after a missed 02:30 backup. Docker does not alert or restart on `unhealthy`; nothing is bundled to send a message (as decided in
  ADR-037). The setup guide says to call `status` from the operator's own monitoring or cron.

**Gap found and closed: a hung run.** The scheduler ran one backup at a time with no limit on its length. A `pg_dump` waiting for a
lock, or a connection that silently stops answering, would block every later backup while nothing failed and nothing was logged, and
only the 26 h limit would eventually show it. Now a run longer than `BACKUP_RUN_TIMEOUT_MINUTES` (360) logs the reason and exits, Docker
(`restart: unless-stopped`) restarts the service, and the start-up catch-up makes a new backup. Proven against a storage stand-in that
accepts requests and never answers: `run-deadline-hang-test.txt` (exit 1 after 60 s with the limit set to 1 minute).

**Changes (all in `apps/backup`, plus compose and the env example):** one shared limit `BACKUP_MAX_AGE_HOURS` (must be above 24) for
`status` and `health`; the age is measured from the backup's start; `BACKUP_RUN_TIMEOUT_MINUTES`; the three settings
(`BACKUP_RETRY_MINUTES` too, which was never passed into the container) are passed through `docker-compose.prod.yml`; 8 new unit tests
(80 in the suite): the recovery-point simulations above, the 26-hour boundary, configuration limits, the run deadline.

**Not tested:** the 02:30 timer firing on its own over days (the arithmetic is simulated; the catch-up start was exercised in the
drill), a destination that is slow rather than down, and the restart-after-timeout under Docker (the process exit was proven; the
restart relies on `restart: unless-stopped`, which the service already has).

## 3. Redis and jobs in flight (the investigation; the fix is described under "Second follow-up")

**How a job moves.** A change writes an `outbox_events` row (status `PENDING`) in the same PostgreSQL transaction. The dispatcher in the
worker process, every second, selects `PENDING` rows (`FOR UPDATE SKIP LOCKED`), adds them to Redis as BullMQ jobs whose id is the row
id, and sets the row to `DISPATCHED` in the same transaction (Redis down → nothing is changed and the rows are tried again). A BullMQ
worker runs the handler for each job: on success the handler's work is done and `lastError` is cleared; on failure it retries with
backoff (5 attempts: 2, 4, 8, 16 s) and the row becomes `FAILED` after the last one. Redis runs with an append-only file on a named
volume (`appendonly yes`, fsync every second).

**What is lost when Redis data is lost** (volume lost, a new host, restore into a stack with a new Redis; also a Redis crash, for the last
second of writes). **A `DISPATCHED` message that had not finished is never run**, because:

1. the dispatcher only looks at `PENDING` rows, and
2. a row's state never says "handled": a handled message looks like `DISPATCHED`, `attempts` ≥ 1, `lastError` null.

Demonstrated against a real Redis and PostgreSQL (`redis-inflight-loss.txt`; the scenario source is `redis-loss-investigation.e2e-spec.ts.txt`,
a throw-away test that is not part of the suite):

- **A.** Dispatched, never started, Redis lost → the handler never ran, the row stays `DISPATCHED` with `attempts=0`, a later dispatch round does nothing.
- **B.** Failed once and waiting to retry, Redis lost → the retry never happens (`attempts=1`, `lastError` set, `DISPATCHED`).
- **C.** A message handled normally looks like `DISPATCHED`, `attempts=1`, `lastError` null.

**What is affected, per kind of message** (from the code): GitHub events (`github.event.received`): the event row stays `RECEIVED`, the
pull-request link or merge is not recorded; notifications (task assigned, chat mention, workflow failed): not created; task events
(`task.created`, `task.status_changed` …): workflows are not evaluated, so an automation does not fire; workflow executions
(`workflow.execution.run`): **already protected**: `WorkflowRecovery` re-queues executions still `QUEUED` or `RUNNING` after 5 minutes (existing
test "recovers an execution whose job was lost"). Presence and rate-limit counters are rebuilt by themselves.

**How big is the window.** A message normally spends well under a second between dispatch and completion; one that keeps failing,
up to about 30 s. For a restore, the messages in flight at the moment of the backup (database snapshot) are lost; in the drill the
stack was idle at backup time, so it did not exercise this. No data in PostgreSQL is lost: the change that caused the message is
saved; what is lost is a follow-up action.

**Can they be reconstructed from the database?** Partly, and **not today**. The rows carry everything needed (type, payload) and the
handlers are required to be safe to run twice (checked: GitHub events lock the row and only handle `RECEIVED`; notifications use a
unique key built from the message; workflow executions are unique per workflow and event). What is missing is any re-dispatch of
`DISPATCHED` rows.

**Proposal (approved, then implemented: see "Second follow-up").** The smallest safe change: in `OutboxDispatcher`, one extra query per round
(or every few minutes) that re-adds to the queue the rows that are `DISPATCHED`, older than a few minutes, and either `attempts = 0`
(never started) or `lastError` set (failing), with the same job id and options. BullMQ ignores a job id it already holds, so a message
still alive in Redis does not run twice; a handled message (`attempts` ≥ 1, no error) is not selected. No schema change, no new
infrastructure, about 25 lines plus tests. Prototype result (`redis-inflight-loss.txt`, scenario D): the lost messages ran once (the
retrying one ran twice in total, the failed attempt plus the recovered one), the message still in Redis ran once, the message handled
earlier did not run again. **Residual risk:** a handler that was _running_ at the moment of the loss cannot be told from one that
finished (its row says `attempts=1`, no error); that window is milliseconds. A `PROCESSED` status would close it but needs a database
migration, which I did not propose as the smallest step. This touches the worker's queue code, so I have not made the change.

Until a decision: documented in ADR-040 and `docs/SETUP_GUIDE.md` section 3f (Redis row of the "not in a backup" table), and
recoverable by hand after a restore with one query that lists the candidates (`status = 'DISPATCHED' AND (attempts = 0 OR "lastError" IS NOT NULL)`
and `createdAt` close to the backup time).

## Second follow-up (approved proposals)

> **Superseded for Redis recovery and the database image:** the re-queue heuristic described first below was not accepted as complete (it
> could not recover a first attempt that died half-way) and was replaced by a durable state machine, and the `gosu` findings were fixed
> by `su-exec`: see `../2026-12-07-m3-followup/README.md` and ADR-040. The text below is kept as the record of that step.

**Redis recovery, implemented.** `apps/api/src/queue/outbox-dispatcher.ts` (once a minute): a row that is `DISPATCHED`, handed over more
than 10 minutes and less than 24 hours ago, with `attempts = 0` or a `lastError`, is added to the queue again under the same job id
(`FOR UPDATE SKIP LOCKED`, at most 50 per round, `dispatchedAt` renewed so it is not picked again for 10 minutes). Rows that may have
finished (`attempts > 0`, no error), `FAILED` rows and `PENDING` rows are never selected. Settings are in `queue.config.ts`. Safeguards,
in layers: BullMQ ignores an existing job id; the row filter; the handlers (GitHub event row locked and handled only while `RECEIVED`,
notification unique key, workflow execution unique per workflow and event, locked runner). Tests: `apps/api/test/outbox-recovery.e2e-spec.ts`,
12 tests on real Redis and PostgreSQL, covering the six required cases (lost queued job; lost job waiting for a retry; a completed job
not run twice; a still-queued job not duplicated; a handler running during the loss, using the real notification handler, one effect;
recovery after Redis returns) plus bounds (window, age, batch). A deliberately weakened filter made case 3 fail, then was restored.
`redis-inflight-loss.txt` and `redis-loss-investigation.e2e-spec.ts.txt` are the earlier investigation, kept.

**What the schema cannot distinguish (not worked around).** A retry running at the moment of the loss looks like a lost retry, so it may
run twice at once; a first attempt that died half-way (`attempts = 1`, no error) looks finished and is not recovered. A migration adding
a "handled" marker would close both; it was not made.

**Database image.** Same Alpine floors as `backup`, new Dockerfile target `postgres` (PostgreSQL 16, same pinned digest). OS findings
14 high → 0. The official image's `gosu` still reports 1 critical and 25 high Go-library findings; see the scan report for the
analysis and the unapplied `su-exec` option. Complete drill on the final images: `drill-rerun-final/` (29 passed, 0 failed).

**Health and status.** One age limit for both (`BACKUP_MAX_AGE_HOURS`, 26, from the backup start). New: `BACKUP_UNHEALTHY_AFTER_FAILURES`
(2) makes the container unhealthy after that many failed attempts in a row, without waiting for the age; the health reason includes the
last error. A run that hangs ends the service after `BACKUP_RUN_TIMEOUT_MINUTES` (360). `status` asks the destination only, so it
cannot see failures that upload nothing (it prints `incompleteSinceLatest` as a hint); the container health can. A restart after a
timeout resets the failure count. The 24-hour recovery point remains a target; a long destination outage exceeds it (simulated 30 h
outage: 55 h) and nothing alerts by itself.
