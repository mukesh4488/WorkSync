# Fencing of stale workers (2026-12-07, fifth review of M2)

The final verification of M2 showed one real duplicate: a worker whose lease had run out (frozen, paused,
starved of the database) could wake up after another worker had taken over and finished the message, and
**run its handler again**. The idempotency keys of the three real handlers made the repeat harmless, but
nothing stopped the late run itself, and the frozen-worker test showed a second effect for a test handler.
This change makes ownership a durable **fencing token** checked by the database in the same transaction as
the effect. Design and limits: ADR-040, paragraph "Fencing of stale workers".

> **Follow-up (2026-12-08, sixth review).** The audit of this report found one unfenced write: the GitHub
> handler's `markFailed` (the event's `FAILED` record after the last attempt). It is now fenced in the same
> transaction, with 4 more tests (the fencing spec has 15), a mutation check and fresh loaded runs; see
> `../2026-12-08-markfailed-fence/README.md`. This report is otherwise kept as written, apart from the
> correction of the loaded-run counts below.

## What changed (application code)

| File                                                                                                                   | Change                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/queue/outbox-handlers.ts`                                                                                | `LeaseLostError`, `OutboxFence`, optional `message.fence`                                                                                                                                                                                                                                                                                         |
| `apps/api/src/queue/outbox-worker.ts`                                                                                  | builds the token (worker, attempt) per claim; `assertOwned(tx)` = `SELECT … FOR UPDATE` on the message row while it is `PROCESSING`, ours, this attempt, and `leaseUntil > clock_timestamp()`; heartbeat renews only a live lease of its own attempt; `COMPLETED` / failure writes are tied to the attempt; `LeaseLostError` leaves the row alone |
| `notification-event-handler.ts`, `github-event-handler.ts`, `workflow-engine.service.ts`, `workflow-runner.service.ts` | the fence is the last statement of the transaction that writes the effects (all return paths); a lost lease is not turned into a failure of the event or of one workflow                                                                                                                                                                          |

No schema change, no new migration, no new setting. Images that carry the change: `api`, `worker` (the
`migrate`, `web`, `collab`, `postgres`, `backup` images are rebuilt from the same sources unchanged).

## Evidence

- `evidence/fencing-spec-pass.log`: `outbox-fencing.e2e-spec.ts`, **11 passed**. Worker A is the BUILT worker
  (`dist/worker.js`) in its own process, stopped with `SIGSTOP` after it claimed the message and before its
  real handler ran; worker B (the test's own application) takes over through normal recovery and completes;
  A is continued and runs the real handler. For notification, GitHub event, workflow engine and workflow
  runner, in two forms each: _natural_ (B's effects and the idempotency guards stay) and _guards stripped_
  (B's effects are removed again, so a stale run that was not fenced would redo them): effects, the message's
  `COMPLETED` record, `attempts` and `completedAt` are unchanged after A wakes up, and A reports
  `LeaseLostError`. Also: an expired lease that nobody took over is not honoured and the message is then
  done once; a takeover waits for the open transaction (the check and the commit are one step); a late
  heartbeat cannot revive an expired lease.
- `evidence/mutation-fence-disabled.log`: the same spec with the fence switched off in the built worker:
  **9 of 11 fail** (all 8 stale-worker cases and the lease-expiry case); the 2 that still pass test
  renewal and the lock, which do not depend on that line. The built file was restored afterwards.
- `flaky/`: the investigation of the intermittent test failure (below). Every run log is kept.
- `drill/`: the full restore drill on the rebuilt production images (tag `m4`).
- `scan/`: Trivy gate on the seven `m4` images and the runtime-image hygiene check.
- `redis-restart-m4/`: the real-Redis restart drill of the previous round, repeated on the `m4` images
  (the fence is in the production worker).

## Results of the final checks

- `npm run test:all` (typecheck, lint, format check, build, unit, API end-to-end, browser): **exit 0**.
  API unit 306, web 341, collaboration 49, backup 82, API end-to-end **1130** (49 suites: 1119 before plus the
  11 fencing tests), browser journeys 67.
- Trivy gate on the seven `m4` images (`scan/scan-gate-output.txt`): **exit 0, 0 HIGH / CRITICAL** in libraries
  and in OS packages for every image. Runtime-image hygiene check (`scan/hygiene-check-output.txt`): ok for
  `api`, `worker`, `collab`, `migrate`.
- Restore drill on the rebuilt production images (`drill/`): **29 passed, 0 failed**.
- Real Redis restart drill on the rebuilt production stack (`redis-restart-m4/result.txt`): **all checks
  passed**; same figures as before (restart keeps queued jobs; deleting the Redis volume loses them and the
  recovery re-queues the 12 lost messages; 84 rows `COMPLETED`, every message started once; 12 notifications,
  12 GitHub events processed, 12 executions, 12 comments; no deadlock).

## The intermittent multi-worker failure

`flaky/before-fix-loaded-multiworker/`: under CPU load (six busy loops) the claim-race test failed in run 2 of
3 with `claims not shared: {"r0":150}`. **The claim itself was correct** (150 claims, one winner each); the
test also demanded that the 150 wins be split between the three processes, which is the scheduler's choice:
the process that got the CPU first won them all. That assertion was wrong. The race now fires every batch at
a shared clock time, asserts what is deterministic (every process tried every message: 150 wins and exactly
300 refusals; a second race on live leases: 450 refusals; a race after expiry: one winner each again) and
only prints the split. Nothing was skipped or relaxed beyond that one assertion.

Later loaded runs found three more **test** races, each fixed at its cause:

- `queue.e2e-spec.ts` read the row right after the handler returned, before the worker wrote `COMPLETED`
  (`flaky/after-diagnostics-combined-loaded/run-2.log`): now waits for `COMPLETED`.
- `workflow-engine-worker` and `workflow-runner-worker` waited a fixed time: now they also wait until every
  message is `COMPLETED` or `FAILED` (10 s at most).
- `outbox-recovery.e2e-spec.ts` test 3 ("a handed-over message that Redis lost is queued again") failed once
  in 6 combined loaded runs (`flaky/after-fix-combined-loaded/run-3.log`: the lost job's handler had run
  within 300 ms of the worker starting). **The cause was never found.** It did not recur in 20 loaded runs of
  that file alone (`flaky/recovery-test3-loaded/`), nor in the 9 later combined loaded runs that completed
  (1 + 8; one of those 9 failed for a different, since-fixed test race). A leftover job in Redis from an
  earlier test is plausible but was **not shown**. The test now checks, before it starts the worker, that
  Redis really holds 0 jobs, and a recurrence reports the row and Redis state in its error message. That is
  a diagnostic, not a fix: treat this as an open, unexplained test failure.

**Correction (2026-12-08).** An earlier version of this report, and the report that accompanied it, spoke of
"8 + 8 later combined loaded runs" and of "16 later combined loaded runs". That was wrong. The exact record is
below. Counts and pass/fail come from the `Tests:` line of each log (and an `npm error code` line for a
failure); the scripts (`/tmp/stress.sh`, `/tmp/stress2.sh`, `/tmp/stress-all.sh`, not part of the repository)
did not record the exit code, so **exit codes were derived from the logs, not recorded**. Times are the
modification times of the log files (container clock, 2026-12-07).

Loaded runs (six busy loops on the test machine), all logs kept. The product sources of the fence were last
edited at 14:18:10; the last test edit of the first fencing round was at 15:31:14.

| Directory                           | Spec pattern            | Runs (log times)                                   | Result                                                                                                                     | Which tree                                                                  |
| ----------------------------------- | ----------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `before-fix-loaded-multiworker`     | `outbox-multiworker`    | 3 (14:14:12, 14:15:09, 14:15:23)                   | 1 passed, **1 failed** (`claims not shared`), 1 interrupted by me to fix the test                                          | **Earlier**: before the claim-race test fix and before the last source edit |
| `after-fix-multiworker-loaded`      | `outbox-multiworker`    | 10 (14:37:14 to 14:45:50)                          | 10 passed                                                                                                                  | After the claim-race fix; before the later test fixes                       |
| `after-fix-combined-loaded`         | `outbox\|queue\|worker` | 6 (14:49:35 to 15:08:11)                           | 5 passed, **1 failed** (`outbox-recovery` test 3, **unexplained**)                                                         | **Earlier**: before the recovery diagnostics (15:08:31)                     |
| `recovery-test3-loaded`             | `outbox-recovery`       | 20 (15:09:31 to 15:20:32)                          | 20 passed                                                                                                                  | After the diagnostics; before the later test fixes                          |
| `after-diagnostics-combined-loaded` | `outbox\|queue\|worker` | 2 complete (15:24:27, 15:27:58) + run 3 (15:31:20) | 1 passed, **1 failed** (`queue.e2e` read the row before `COMPLETED`, a test race, fixed); run 3 was partial, stopped by me | **Earlier**: before the final test fixes (15:31:14)                         |
| `after-test-fixes-combined-loaded`  | `outbox\|queue\|worker` | **8** (15:35:28 to 16:00:59)                       | **8 passed**                                                                                                               | **After the final test fixes (15:31:14)**                                   |

"Combined" is `outbox|queue|worker` (8 spec files, 76 tests including the fencing spec). Totals for the
combined pattern: 16 complete runs (6 + 2 + 8): 14 passed, 2 failed; one more was partial. **Only the last
8 combined runs ran on the final tree of the first round, and all 8 passed.** The first 8 completed combined
runs (6 + 2) ran on earlier trees and include both failures.

## Limits (what is NOT guaranteed)

- **One effect, not one run.** A handler can still run twice (crash after the commit and before
  `COMPLETED`; a run that commits just before its lease ends and is then frozen). The second run finds the
  effects made and writes nothing new. Exactly-once delivery is not claimed.
- The fence covers effects written to this database in the fenced transaction. Live hints sent after the commit
  are outside it (ids only, repeatable). No current handler calls an outside service; one that did could not be
  fenced atomically and would need the other service's idempotency key.
- A handler called directly without a fence (tests, tools) is not fenced; the worker always supplies one.
- A run that loses its lease is dropped without a failure count; the message waits for recovery
  (about one lease plus one recovery round, two minutes by default) if nobody else owns it.
- The tests freeze a process on one host with `SIGSTOP`; a network partition between a worker and PostgreSQL,
  PostgreSQL failover and multi-host clock behaviour were not tested (the lease check uses the database clock).
- The fencing spec runs the built `dist/` worker and fails fast if `dist/` is older than `src/`: build first
  (`npm run build`, which `npm run test:all` does).
