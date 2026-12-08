# Trivy scan of the Phase 16 M2 `backup` image

Trivy 0.77.0, vulnerability database downloaded on 2026-12-07 for both scans below (same database, so the two results are
directly comparable). Gate script: `infrastructure/docker/verify/scan-images.sh`.

| Image                                 | Findings, OS packages (Alpine 3.24.4)                | Findings, libraries |
| ------------------------------------- | ---------------------------------------------------- | ------------------- |
| `worksync/backup:m2` (first review)   | **14 HIGH**, 13 MEDIUM, 13 LOW (40), 0 CRITICAL      | 0                   |
| `worksync/backup:m2b` (after the fix) | **0** (no finding of any severity), gate exit code 0 | 0                   |

Files: `backup-before.trivy.json.gz` / `backup-before.csv` (the first scan: complete result, and the 14 high findings),
`backup-after.trivy.json.gz` (complete result of the rebuilt image, which has no findings).

## The 14 high findings (all had a fix in the same Alpine release)

| Package(s)                                  | Installed  | Fixed in               | CVEs                                                                                                     | Reachable in this image?                                                                                                                                  |
| ------------------------------------------- | ---------- | ---------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `busybox`, `busybox-binsh`, `ssl_client` ×3 | 1.37.0-r31 | 1.37.0-r32             | CVE-2026-140044 (information disclosure through BusyBox's HTTP daemon document root)                     | No: nothing starts `httpd`; the container has no listening port.                                                                                          |
| `libcrypto3`, `libssl3` ×4                  | 3.5.9-r0   | 3.5.9-r2 and 3.5.10-r0 | CVE-2026-107494, CVE-2026-124709 (denial of service in OpenSSL's QUIC handling)                          | Not through QUIC: libpq uses TLS over TCP. The libraries are loaded by `pg_dump`, `pg_restore` and `psql` (not by `node`, which carries its own OpenSSL). |
| `libxml2` ×7                                | 2.13.9-r2  | r3, r4 and r5          | CVE-2026-11979, CVE-2026-86138, -86139, -86140, -86142, -86143, -86144 (memory corruption, parser flags) | Not linked by `pg_dump`, `pg_restore`, `psql` or `node` (checked with `ldd`); present only because the PostgreSQL image holds a database server.          |

Actual risk before the fix was low (nothing reachable), but the findings were fixable, so they were fixed rather than explained.

## What was done

- `postgres:16-alpine` has **no newer digest** than the pinned one (checked on 2026-12-07; the `16-alpine3.24` and `16.16-alpine`
  tags are the same digest, and there is no Alpine 3.25 build of PostgreSQL 16). A different base was rejected: Alpine 3.25 packages
  PostgreSQL 17, 18 and 19 clients only (not 16).
- The `backup` target of `infrastructure/docker/Dockerfile` now runs one extra step as root:
  `apk add --no-cache 'busybox>=1.37.0-r32' 'busybox-binsh>=1.37.0-r32' 'ssl_client>=1.37.0-r32' 'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' 'libxml2>=2.13.9-r5'`.
  These are **floors**: the build fails if the repository cannot supply them, and a newer version is accepted. Only these six packages
  change, from the same Alpine release as the base (same ABI). Nothing is suppressed or ignored; the scanner gate is unchanged.
- Installed afterwards (checked inside the image): busybox, busybox-binsh, ssl_client 1.37.0-r32; libcrypto3, libssl3 3.5.10-r0;
  libxml2 2.13.9-r5. `pg_dump`, `pg_restore` and `psql` are still PostgreSQL **16.16** and still resolve every library.
  No proxy, certificate or sandbox path is in the image's environment or history (checked).
- Cost: the image is about 11.8 MB larger (the replaced files stay in the lower layer): 622,534,274 → 634,339,090 bytes.
- Verified by the unchanged functional drill on the rebuilt image: `docs/backup-drills/2026-12-07-m2-followup/drill-rerun/`.

## Limits of this fix

- **Reproducibility.** The base digest is pinned, but this step fetches the newest security build from Alpine's repository, so two
  builds on different days can differ in these six packages (never below the floors). When a rebuilt `postgres:16-alpine` digest
  contains these versions, move the base digest (database service and backup image together, ADR-038) and delete the step.
- **The production `postgres` service** is covered by the second follow-up below (it was not part of the first fix).
- A scan only knows published advisories; "0 findings" is not "no vulnerabilities".
- Container (daemon) hardening is unchanged: user 65532, read-only root filesystem, all capabilities dropped,
  `no-new-privileges`, no published port, no volumes.

## Second follow-up: the production `postgres` service (2026-12-07)

The same six-package floors were applied to the production database server. The Dockerfile has a new `postgres` target (the same
pinned `postgres:16-alpine` digest, PostgreSQL still **16**, plus the `apk add` step above); `backup` is now built `FROM postgres`, so the
server and the dump tools are always the same build, and the production Compose service builds that target
(`worksync/postgres:${WORKSYNC_VERSION:-local}`). Nothing is suppressed.

| Image                                                                                  | OS packages, high / critical | Libraries, high / critical |
| -------------------------------------------------------------------------------------- | ---------------------------- | -------------------------- |
| `worksync/backup`, `api`, `worker`, `collab`, `migrate`, `web` (`m2d`, `m3`)           | 0 / 0                        | 0 / 0                      |
| `worksync/postgres:m2d` (floors only; the Go `gosu` of the official image still there) | 0 / 0 (was 14 high)          | **25 high / 1 critical**   |
| `worksync/postgres:m3` (floors plus `su-exec`, third follow-up)                        | 0 / 0                        | 0 / 0                      |

`infrastructure/docker/verify/scan-images.sh` over all seven `m2d` images exited 1 (the `postgres` library line only);
over all seven `m3` images it **exits 0** (`gate-final-m3.txt`; `gate-final-m2d.txt` is kept as the earlier result).

**What the remaining findings were.** The official PostgreSQL image starts as root and drops to the `postgres` user with `gosu`, a Go
program built with Go 1.24.6; the findings were in that Go standard library (not in PostgreSQL or Alpine). `gosu` is run only by the
entrypoint, once, to switch user and `exec`; it parses no network input. They were reported, not hidden. `backup` deletes `gosu` (it
needs only the client tools).

**Third follow-up: fixed.** The `postgres` target now replaces `gosu` with Alpine's `su-exec` (`su-exec>=0.3-r0`, same command line): the
Go binary is deleted in one layer and the links are created in the next (the scanner reads layers one by one). Only the database image
has it. Behaviour checked on the built image (`docs/backup-drills/2026-12-07-m3-followup/su-exec-verify.txt`): PostgreSQL 16.16 as PID 1
with uid 70, data directory ownership, fresh initialisation, SIGTERM and SIGINT reaching PostgreSQL, graceful shutdown, restart, crash
recovery. Alternative still open: move the base digest when the official image is rebuilt with a newer Go.

Functional checks: the complete restore drill ran on the `m2d` images (`docs/backup-drills/2026-12-07-m2-followup/drill-rerun-final/`,
29 passed, 0 failed) and again on the `m3` images built by the production Compose file (`docs/backup-drills/2026-12-07-m3-followup/drill/`, 29 passed, 0 failed): database start-up on the patched image, 13 migrations, backup, restore into a new stack, application login,
data and attachment. The `postgres` and `backup` tools report PostgreSQL 16.
