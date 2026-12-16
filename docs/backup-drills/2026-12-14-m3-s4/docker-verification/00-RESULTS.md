# Final Docker verification, S4 / S4R (2026-12-15)

Tag `s4r`, built from the current uncommitted tree. Docker daemon started for this task (it was not running).
Deletion switch `RETENTION_DELETE_ENABLED` was `false` in every container; no staging, commit or push.

| # | Check | Result |
|---|---|---|
| 1 | Backup image `worksync/backup:s4r` (id 342d26c2fe64) built; Trivy | PASS: build exit 0; Trivy 0 vulnerabilities of any severity (re-scanned after the drill rebuilt the tag: libraries HIGH=0 CRITICAL=0, OS HIGH=0 CRITICAL=0); image `tar.js` identical to the local build (hdrcharset present) |
| 2 | `restore-drill.sh all` (projects wsm2src, wsm2rst, container wsm2-offsite) | PASS: 29 PASS / 0 FAIL, all 11 steps. Attempt 1 failed at the restored-app step with CERT_HAS_EXPIRED: an expired 7-day throw-away cert left in /tmp/worksync-tls by an earlier session (environment, not product); rerun with a fresh TLS_FRONT_CERT_DIR passed (04-attempt1-diagnosis.txt) |
| 3 | Separate containers on `postgres:16-alpine` (retention = worksync/api:s4r real code, backup = worksync/backup:s4r real CLI and lock) | PASS: 36 PASS / 0 FAIL in the final run (05-lock-verify.log, lock-verify-evidence/results.tsv) |

Check 3 took 5 runs. Runs 1-4 are kept: two harness bugs of mine (the image entrypoint is already the CLI, so `backup list`
had run backups; a helper name clash) and one analysis that was too coarse (the backup's "released" log line is written after the
unlock and the psql close, so two commits 2-3 ms before it looked like overlaps). Final run adds a separate witness container
sampling pg_stat_activity/pg_locks every ~5 ms: 5305 samples, DELETE running in 243, a backup holding the key in 238,
DELETE without the key 0, DELETE while a backup holds the key 0. Batches: 2504, committed 2107, busy (refused) 397, errors 0.

Scope limits: `batch` mode calls the real `pruneCompletedOutboxBatch` directly on the disposable database (the deployed switch
stays off; the real RetentionService `apply` was run and REFUSED, S1). The run key is exercised with the real lock module, not
through a deleting `apply`. Clean-up: only ws-s4v-* containers, the ws-s4v-net network and 66 anonymous volumes created by these
runs were removed, by name. Two networks wsm2src_edge / wsm2rst_edge pre-existed and remain; the 7 `:s4r` images remain.
