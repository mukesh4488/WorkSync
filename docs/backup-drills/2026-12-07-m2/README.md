# Restore drill, Phase 16 M2 (ADR-040)

Run on 2026-12-07 with `infrastructure/backup/drill/restore-drill.sh all` (image tag `m2`, built from the working tree). It
starts a copy of the production Compose stack (`wsm2src`), fills it with real application data through the deployed browser
journey (twice, so two organizations), backs it up to a **second, throw-away MinIO** (the offsite destination), then builds a
**brand-new stack with empty volumes** (`wsm2rst`) and restores into it. Everything was removed afterwards (0 containers, 0
volumes, 0 networks left). The sandbox clock and hardware make the times **relative**, not benchmarks. Result: **29 checks
passed, 0 failed.**

## What was checked, and the evidence file

| Check                                                                                                                                    | Result                                                                                                                              | Evidence                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Source data: 42 tables, 85 rows, 13 migrations, 2 stored attachments (17,600 bytes)                                                      | fingerprint taken (rows and an MD5 of all rows per table, size and SHA-256 per stored file)                                         | `fingerprint-source.json`, `playwright-source-*.txt`                                                   |
| Backup 1: dump, archive, encrypt, upload, read back, manifest                                                                            | complete in 1.3 s; 186,001 bytes stored (database 163 KB + files 23 KB)                                                             | `backup-1.out`, `list-after-backup-1.json`, `status.json`, `retention-plan.json`, `verify-latest.json` |
| No destination configured; destination is the stack's own MinIO; key missing; key too short                                              | refused: exit 2, 3, 2, 2                                                                                                            | `negative-tests.txt`                                                                                   |
| Offsite storage down during a backup                                                                                                     | exit 1 after 1.1 s; **no backup recorded** (still 1 complete)                                                                       | `negative-tests.txt`, `timings.txt`                                                                    |
| Wrong encryption key                                                                                                                     | detected as "different encryption key", exit 1                                                                                      | `negative-tests.txt`                                                                                   |
| Restore aimed at the live database (holds data); with `--allow-non-empty` only; with no target named                                     | refused: exit 3, 3, 2; **production data unchanged** (fingerprints identical)                                                       | `negative-tests.txt`, `fingerprint-source-after-negative.json`                                         |
| A flipped bit in the encrypted database dump; a truncated file archive                                                                   | `verify` refuses both (exit 1); `restore latest` refuses before touching the target (empty)                                         | `negative-tests.txt`                                                                                   |
| **Restore** of the latest backup into the empty stack                                                                                    | 1.4 s for the command (verify 90 ms, database 0.4 s, files 17 ms)                                                                   | `restore.out`                                                                                          |
| Restored database and files compared with the source, **before** the application starts                                                  | **identical**: every table's rows and MD5, 13 migrations, both files' SHA-256 and types                                             | `fingerprint-restored-before-app.json` (equal to `fingerprint-source.json`)                            |
| `prisma migrate deploy` on the restored database                                                                                         | "13 migrations found ... No pending migrations to apply."                                                                           | `restored-migrate.log`                                                                                 |
| Application on the restored stack: log in as a person from the backup (Argon2 hash restored), read the organization, download attachment | login 200, e-mail matches, organization found, attachment 8,800 bytes, **SHA-256 matches**                                          | `restored-app-check.json`                                                                              |
| Full deployed browser journey on the restored stack (register, task, live update, worker, attachment, live co-editing)                   | 1 passed                                                                                                                            | `playwright-restored.txt`                                                                              |
| Repeat a restore (files only, `--allow-non-empty --replace-live-data`)                                                                   | safe: nothing changed; the second database restore and a non-empty bucket without flag refused                                      | `negative-tests.txt`, `fingerprint-restored-final.json`                                                |
| Scale: scratch database of 3,000,000 rows (856 MB on disk)                                                                               | backup 19.7 s (177 MB stored), restore 15.7 s, identical (count + MD5 of all rows)                                                  | `scale-backup.out`, `scale-restore.out`, `timings.txt`                                                 |
| Large file path against the real offsite storage: 200 MiB and 800 MiB multipart upload, download, decrypt                                | exact SHA-256 match; **peak memory 146 MiB at both sizes** (about 75 MiB/s in this sandbox)                                         | `large-check.json`, `large-check-800.json`                                                             |
| What the offsite operator can see                                                                                                        | no plaintext marker in either stored file; none of the 11 generated secrets in any evidence file or container log                   | `drill.log`                                                                                            |
| The scheduled service (compose profile `backup`)                                                                                         | caught up at start (backup made), healthy; user 65532, read-only filesystem, all capabilities dropped, no-new-privileges, no volume | `daemon.log`, `daemon-container.txt`, `daemon-list.json`                                               |

## Measured recovery (relative numbers; sandbox, tiny application data, Docker on one machine)

| Step                                                                                      | Time       |
| ----------------------------------------------------------------------------------------- | ---------- |
| Restore stack's data services up and healthy (empty PostgreSQL + MinIO)                   | 11.3 s     |
| **Restore command** (verify the backup, restore database and files), application data     | **1.4 s**  |
| Rest of the stack up and healthy (migrate job + API, worker, collab, web)                 | 18.2 s     |
| **Total, empty volumes to a verified application** (login, data, attachment)              | **46.4 s** |
| Restore command, 856 MB scratch database (verify download and decrypt, then `pg_restore`) | 15.7 s     |
| Backup of that database (dump, encrypt, upload, read-back verification)                   | 19.7 s     |

Real recovery time grows with database size (about 16 s per 856 MB here, plus the time to fetch the encrypted backup over
your real network link) and with the number and size of stored files. **RTO is a measurement of this drill, not a promise.**

## Not covered by this drill

See ADR-040 and `docs/SETUP_GUIDE.md` section 3f: an offsite service other than MinIO (the S3 calls used are the common
subset: HeadBucket, Put/Get/List/Head object, multipart upload); a blackholed (not refusing) destination; a database much
larger than 856 MB; Redis (queues) and the stack's secrets are not part of a backup; multi-key rotation; the 02:30 UTC
timer firing on its own (the schedule arithmetic is unit-tested, the start-up catch-up was exercised here).
