# Fencing of the GitHub event failure record (2026-12-08, sixth review of M2)

The evidence audit of the fencing work (`../2026-12-07-fencing/`) found one write outside the fence: the
GitHub event handler's `markFailed`. This report covers the fix, its tests, the repeated loaded runs, and
the final verification of the whole of M2 on the rebuilt production images. Design: ADR-040, paragraph 7 of
"Fencing of stale workers".

## The problem

After the last attempt of a GitHub event failed, `GitHubEventHandler.markFailed` set the event to `FAILED`
with a plain update, outside the fenced transaction. A stale worker (frozen, its lease taken over) that
reached that line could mark `FAILED` an event that another worker owned and was still processing. Only a
`RECEIVED` event is processed, so the owner would then skip it: a lost event.

## The change (application code)

`apps/api/src/github/github-event-handler.ts`, `markFailed` only:

- the update of the event and `message.fence.assertOwned(tx)` are **one transaction**; the check is its last
  statement (the same rule as in `process`; same lock order, event row then message row, so no deadlock);
  there is no pre-check outside the transaction;
- a lost lease throws `LeaseLostError`, which replaces the original error in `handle`: the worker leaves the
  message alone, as for the effects;
- any other error while recording is logged and the event stays `RECEIVED` (the safe state), as before.

No schema change, no new setting, no other source file. Test code: `apps/api/test/outbox-fencing.e2e-spec.ts`
(15 tests now, 4 new) and `apps/api/test/fixtures/frozen-worker-preload.ts` (test-only switches: an injected
processing error, a gate in front of the real `markFailed`, the attempt limit of the worker process).

## The tests (real PostgreSQL and Redis, the BUILT worker as a separate process)

The worker is started with an injected processing error (the only thing injected: `handle`, the retry-limit
rule, `markFailed`, the transaction and the fence are the product's) and an attempt limit of 3; its message
is claimed as attempt 3, so it reaches the failure path, and the process is frozen with `SIGSTOP` right in
front of the real `markFailed`.

1. Another worker owns the message with a live lease and has not finished; the stale worker is continued:
   the event stays `RECEIVED` (no error text, no `processedAt`), the owner's claim (`lockedBy`, `attempts`,
   `leaseUntil`) is unchanged, and the event is still processed normally afterwards.
2. Another worker completed the message (naturally, and with its effects stripped so that only the fence can
   stop the stale run): the event, the message's `COMPLETED` record, `attempts` and `completedAt` do not
   change; no event and no message is `FAILED`.
3. The current owner that reaches the retry limit (not frozen): the event is `FAILED` with the error text and
   `processedAt`, the message records `lastError`, nothing is linked. The legitimate path still works.

- `failure-path-pass.log`: the 4 tests pass (exit 0, 2026-12-08 03:06:59 to 03:07:34).
- `mutation-markfailed-fence-removed.log`: the fence removed from the built `markFailed` (one line;
  the built file was restored afterwards, same sha256): **3 of the 4 fail** (the live-lease case and both
  completed-by-another-worker variants); the owner's legitimate path passes, as it should.
- `relevant-e2e-unloaded.log`: `outbox|queue|worker|github` (13 suites, 226 tests): exit 0.

## Loaded runs of the fencing spec (six busy loops on the test machine)

Scripts: `/tmp/stress2.sh` (first set) and `loaded-fencing-v2.sh` in this directory (second set, copy of the
scratchpad script). Times are UTC, the container clock.

**First set, kept unchanged** (`loaded-fencing-after-markfailed-fix/`, `loaded-fencing.driver.log`; script
exit 0). `stress2.sh` does not record the exit code of a run, so the exit codes below are **derived** from the
`Tests:` line and an `npm error code` line, not recorded:

| Run | Finished | Tests                   | Exit (derived) |
| --- | -------- | ----------------------- | -------------- |
| 1   | 03:17:08 | 15 passed               | 0              |
| 2   | 03:19:19 | **1 failed**, 14 passed | **1**          |
| 3   | 03:21:25 | 15 passed               | 0              |
| 4   | 03:23:33 | 15 passed               | 0              |
| 5   | 03:25:39 | 15 passed               | 0              |
| 6   | 03:27:43 | 15 passed               | 0              |

The failure of run 2 (`run-2.log`) was the new test 3 above, line `expect(row.lastError).toBe('injected
processing failure')` received `null`. The test read the outbox row right after the worker logged
`MARKFAILED_DONE`; the worker writes the message's `lastError` later, in `release`, after the handler has
thrown. Under load the read came first. **Likely cause, not proven** (the row state was not captured). It was
a race in the new test, not a product defect: the event record had already been written correctly.

**The test fix** (test file only): the test waits, bounded (30 s) and condition-based (`until`), for the
row's `lastError`, then asserts the outbox `lastError` and that the event is still `FAILED` with the same
error text; on a timeout the error message carries the row's status, attempts and `lastError`.

**Second set, fresh** (`loaded-fencing-after-test-fix/`, `loaded-fencing-v2.driver.log`); the driver records
the exit code of every run and stops at the first failure:

| Run | Start - end (UTC)   | Exit | Tests     | Jest time |
| --- | ------------------- | ---- | --------- | --------- |
| 1   | 03:37:41 - 03:39:52 | 0    | 15 passed | 121.2 s   |
| 2   | 03:39:52 - 03:42:01 | 0    | 15 passed | 119.2 s   |
| 3   | 03:42:01 - 03:44:06 | 0    | 15 passed | 115.3 s   |
| 4   | 03:44:06 - 03:46:12 | 0    | 15 passed | 116.6 s   |
| 5   | 03:46:12 - 03:48:17 | 0    | 15 passed | 115.8 s   |
| 6   | 03:48:17 - 03:50:23 | 0    | 15 passed | 116.4 s   |

`completed pass=6 fail=0`. Six runs are a small sample: they show no recurrence, they do not prove none.

## Final verification of M2 (this tree)

- `npm run test:all` **attempt 1** (`testall-attempt1-FAILED-postgres-down.log`, 05:28:08 to 05:30:43,
  exit 1): typecheck, lint, format check, build, API unit (306) and web (341) passed; the collaboration unit
  tests failed with `connect ECONNREFUSED 127.0.0.1:5432`. The sandbox had restarted at 05:27:26 and
  PostgreSQL, Redis and Docker were not running; I had not checked before launching. Environmental, not a
  code failure; kept as evidence.
- `npm run test:all` **attempt 2** (`testall-attempt2.log`, 05:32:46 to 05:44:11, **exit 0**): API unit
  **306** (30 suites), web **341** (30 files), collaboration **49** (3 suites), backup **82** (7 suites),
  API end-to-end **1134** (49 suites; 1130 before plus the 4 new tests), browser journeys **67**. The three
  edited source/test files had the same sha256 before, during and after the run.
- Images: `restore-drill.sh build` (tag `m4`, 05:45:09 to 05:46:28): `api` and `worker` were rebuilt; the
  five others were taken from cache. The `dist/` directory of both rebuilt images (411 files) is identical
  to the `dist/` that `test:all` tested (`diff -r` without filter, exit 0), and the built
  `github-event-handler.js` contains the fenced `markFailed`.
- Trivy gate on the seven `m4` images (`scan/scan-gate-output.txt`, 05:46:47 to 05:47:06): **exit 0, 0 HIGH
  and 0 CRITICAL** in libraries and in OS packages of every image. Runtime-image hygiene
  (`scan/hygiene-check-output.txt`): ok for `api`, `worker`, `collab`, `migrate`, exit 0.
- Restore drill on the rebuilt images (`drill/drill.log`, 05:47:23 to 05:51:35, `restore-drill.sh` steps
  source, populate, backup, negative, restore, scale, large, leak, daemon, down): **29 passed, 0 failed**.
- Real Redis restart drill on the rebuilt production stack (`redis-restart-m4/`): **ALL CHECKS PASSED** (`result.txt`: 18 `PASS` lines, 0 `FAIL`; run
  05:51:56 to 06:05:49). Same figures as in the earlier rounds: a normal Redis restart keeps the queued jobs; deleting the Redis volume loses them, and the recovery re-queued the 12 lost messages (one log line in `worker-recovery-lines.txt`); `kill -9` lost none in this run (it can lose the last second of writes in another run, which the same recovery covers); 84 rows `COMPLETED`, every message started once (attempts 1 for all 84); 12 tasks, 12 notifications, 12 GitHub events `PROCESSED`, 12 pull-request links, 12 executions `SUCCEEDED`, 12 comments. The evidence of the earlier rounds (`../2026-12-07-final-verification/redis-restart/`, `../2026-12-07-fencing/redis-restart-m4/`) is unchanged; it describes the code of that time, and this run repeats it on the final code.

The sandbox proxy had a new port after the restart, so the build used a new override file outside the
repository (`sandbox-build-2.yml` in the scratchpad: the same settings as the old one, the new proxy address).
The production Compose file and the product files are unchanged by it.

## What is still true (limits)

- **One effect, not one run**; exactly-once delivery is not claimed (ADR-040).
- Not fenced: the live hints after the commit (ids only, repeatable) and the worker's `onFailed` (it only
  touches rows still `PENDING` or `DISPATCHED`, never a `PROCESSING` or `COMPLETED` row).
- The unexplained `outbox-recovery` test 3 failure of 2026-12-07 (1 in 6 combined loaded runs) is **still
  unexplained**; see `../2026-12-07-fencing/README.md`. It did not recur in any later run, which proves
  nothing about its cause.
- One host, `SIGSTOP` freezes only: no network partition between a worker and PostgreSQL, no PostgreSQL
  failover, no multi-host clock behaviour.
- The exit codes of the first set of loaded runs, and of all loaded runs of 2026-12-07, were derived from the
  logs, not recorded.
