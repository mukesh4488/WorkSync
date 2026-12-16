# WorkSync — Setup Guide

_This guide grows as phases are completed. Sections marked (planned) do not work yet._

## 1. Prerequisites

| Tool               | Needed version  | Why                           |
| ------------------ | --------------- | ----------------------------- |
| Node.js            | 22 LTS or newer | Runs all apps                 |
| npm                | 10+             | Package manager (workspaces)  |
| Git                | any recent      | Version control               |
| Docker Desktop     | recent          | Runs PostgreSQL, Redis, MinIO |
| VS Code (optional) | any             | Editor                        |

Check your versions (PowerShell):

```powershell
node --version
npm --version
git --version
docker --version
```

## 2. Installing Docker Desktop (Windows 11)

1. Download from https://www.docker.com/products/docker-desktop/ and run the installer.
2. Keep "Use WSL 2" ticked. Restart Windows when asked.
3. Open Docker Desktop and wait until it says "Engine running".
4. Verify: `docker --version` and `docker compose version` both print a version.

If it complains about virtualization, enable "Virtualization" (Intel VT-x / AMD-V) in BIOS.

## 2b. Object storage (MinIO from Chainguard)

File attachments are stored in S3-compatible object storage. The official `minio/minio` image is **no longer published on Docker Hub** (MinIO stopped distributing community images in October 2025), so WorkSync uses **Chainguard's maintained build of MinIO**: `cgr.dev/chainguard/minio` (see `DECISIONS.md`, ADR-013).

- `docker compose up -d` starts PostgreSQL, Redis **and MinIO**. No extra login is needed to pull the image.
- The API is at http://localhost:9000 and the web console at http://localhost:9001. Sign in with `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` from your `.env` (defaults are for local development only).
- The image is **pinned by digest** in `docker-compose.yml`, so everyone runs exactly the build we verified (MinIO `RELEASE.2026-11-23T00-10-37Z`). It has no shell tools such as curl, so the health check uses bash directly.
- The API connects with the `S3_*` settings in `.env` (see `.env.example`): `S3_ENDPOINT` (http://localhost:9000), `S3_ACCESS_KEY` and `S3_SECRET_KEY` (use your `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` for local development), `S3_BUCKET` (default `worksync-files`, created automatically on start). If `S3_ENDPOINT` is empty the API still runs, but uploading attachments answers "File storage is not configured".
- MinIO is licensed **AGPLv3**. Running it as a separate service in Docker is fine; if WorkSync is ever distributed commercially, re-check the license terms.

**Updating the image** (do this occasionally for security fixes):

```powershell
docker pull cgr.dev/chainguard/minio:latest
docker image inspect cgr.dev/chainguard/minio:latest --format "{{index .RepoDigests 0}}"
```

Copy the printed `sha256:…` into the `image:` line of `docker-compose.yml`, run `docker compose up -d`, and check `docker compose ps` shows `healthy`.

## 3. First-time project setup

Run each command from the project folder (`C:\Users\Asus\Desktop\worksync`) in PowerShell.

```powershell
npm install
```

```powershell
copy .env.example .env
```

Then open `.env` and replace `JWT_ACCESS_SECRET` with a real random value:

```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
```

Optionally add a second secret, `REFRESH_RECOVERY_SECRET` (same command, any random 32+ characters). It lets a browser safely repeat a refresh whose answer was lost, instead of signing the person out (ADR-035, point 9). It is **required in production** (the API refuses to start without it) and optional locally: without it everything works, but a lost answer signs you out. All API servers must share the same value. Changing it later signs nobody out; it only stops recovery of refreshes that were in flight at that moment.

```powershell
docker compose up -d
```

```powershell
npm run build:packages
```

```powershell
npm run db:migrate
```

Start the whole app (API and website together; it rebuilds the shared packages first, then watches for changes):

```powershell
npm run dev
```

Success looks like three coloured log streams: `[api]` ending with "WorkSync API listening on http://localhost:4000/api/v1", `[collab]` saying "Collaboration server listening on ws://127.0.0.1:4001", and `[web]` showing `Local: http://localhost:5173/`.

- Website: open http://localhost:5173 and click **Get started** to create an account.
- API health check: http://localhost:4000/api/v1/health/ready should show `{"status":"ok","database":"up"}`.

Live updates use a WebSocket connection to the same address (`/api/v1/socket.io`, forwarded by Vite). After you start the app, open a project: a green **Live** dot in the project header means it is connected. If it says "Reconnecting…", check that the API is running.

Press `Ctrl+C` in the terminal to stop all three. The third stream, `[collab]`, is the **collaboration server** that makes shared documents work (it must be running to edit documents; it prints "Collaboration server listening on ws://127.0.0.1:4001"). To run only one, use `npm run dev:api`, `npm run dev:collab` or `npm run dev:web`.

Postgres runs on 5432, Redis on 6379 and MinIO on 9000 (console 9001, see 2b). The browser only talks to port 5173; Vite forwards `/api` requests to the API on 4000 and `/collab` (live document editing) to the collaboration server on 4001, so login cookies work exactly as they will in production.

## 3b. Running the tests

```powershell
npm test
```

Unit and component tests for the API and the website. Expected: `Tests: 76 passed` (API), `Tests  75 passed` (web) and `Tests: 26 passed` (collaboration server; it uses its own database `worksync_collab_test`).

```powershell
npm run test:e2e
```

End-to-end tests. They automatically create and use a separate database called `worksync_test`, so your real data is never touched. Postgres and Redis must be running (Docker). The expected result is every test passing; the exact counts are in `IMPLEMENTATION_STATUS.md` (the number grows with each phase).

**File attachments in tests.** If `S3_ENDPOINT` is set in `.env` (for example your local MinIO), the attachment tests use that real MinIO with a separate bucket, `worksync-test-files`, which is emptied before each run. If it is **not** set, the tests start a small in-process S3 stand-in (`apps/api/test/fake-s3.ts`) so the suite runs anywhere. The stand-in proves WorkSync's own logic (keys, headers, who may download, cleanup on delete, behaviour when storage is down). It does **not** verify request signatures, bucket policies, TLS, large uploads or MinIO-specific behaviour, so before a release, also run the attachment tests once with MinIO running and `S3_ENDPOINT` set:

```powershell
docker compose up -d
npm run test:e2e -w @worksync/api -- test/attachments.e2e-spec.ts test/realtime.e2e-spec.ts
```

Expect the same tests to pass, with **one** test skipped: "answers 503 and keeps no database row when the storage is down", which needs the stand-in to switch storage off on demand. The key-name and organization-prefix tests run against MinIO too: they read the stored keys back from MinIO's own bucket listing.

**Browser tests (Playwright).** These drive a real Chromium through real user journeys against a complete, separate stack (API, background worker, collaboration server and the built website) on their own ports (4100, 4101, 4173) and their own database `worksync_e2e`, which is recreated on every run. They never touch a development stack or its data. Postgres and Redis must be running, and the project must be built:

```powershell
npm run build
npx playwright install chromium   # once; skip it if a Chromium is already installed
npm run test:browser:built        # or: npm run test:browser (builds first)
```

**Everything in one command.** `npm run test:all` runs type-check, lint, format check, build, the unit tests of every workspace, the API end-to-end suites and the browser suite, and stops at the first failure. It needs Postgres, Redis and a Chromium (see above). Real MinIO is **not** part of it (see the attachments paragraph; it was run separately in Phase 15, see `IMPLEMENTATION_STATUS.md`).

**Performance guards (no timing).** `apps/api/test/performance.e2e-spec.ts` counts the database statements of 15 list and detail endpoints with 20 and with 400 rows and fails if the count grows with the data or passes a written budget, and checks the page-size caps. It does not measure seconds, so it cannot flake on a slow machine. `e2e/tests/bundle.spec.ts` fails if the built website grows past its written size budget.

**Responsive checks.** `e2e/tests/responsive.spec.ts` opens the main pages at phone, tablet and laptop widths and fails on sideways scrolling, an unreachable menu or a clipped action. Failures name the element that overflows.

Build the website in a shell where `NODE_ENV` is not set to `development` (Vite honours it, and a shell that has `.env` loaded into it makes a 2.2 MB development bundle instead of the 1.8 MB production one); the bundle test says so if that happened. The applications read `.env` themselves, so exporting it into the shell is not needed for `npm run build`.

On a machine with a Chromium already installed, set `PLAYWRIGHT_CHROMIUM_PATH` to its executable. Test people and organizations are created through the API with unique names, so tests are independent and nothing needs cleaning up. Failed tests leave a screenshot in `e2e/.results/` (ignored by git).

## 3c. Useful commands

| Command                             | What it does                                |
| ----------------------------------- | ------------------------------------------- |
| `npm run lint` / `npm run format`   | Check code quality / auto-format            |
| `npm run typecheck`                 | Check TypeScript types                      |
| `npm run build`                     | Build shared packages, the API and the web  |
| `npm run dev`                       | Run API + website together (development)    |
| `npm run db:migrate`                | Apply database changes (creates new tables) |
| `npm run db:studio`                 | Open a visual database browser              |
| `npm run docker:ps` / `docker:down` | Show / stop Postgres and Redis              |

## 3d. GitHub integration (optional) and the background worker

Everything works without GitHub. Settings → Integrations then says "GitHub is not set up on this server". The automated tests use a fake GitHub and signed sample payloads, so they never need these steps. Do this part only when you want the real thing.

**What you need:** Redis running (`docker compose up -d` starts it, or `redis-server`), a GitHub account that administers at least one test repository, and a **public https address** that reaches your API (GitHub's servers must be able to call it).

### Step 1 — A public address for the API (development)

GitHub cannot reach `localhost`. Use a tunnel, for example `cloudflared tunnel --url http://localhost:4000` or `ngrok http 4000`. Note the https address it prints, for example `https://abc-123.trycloudflare.com`. In production this is simply your API's public address. Use only https.

### Step 2 — Register a GitHub OAuth App

GitHub → **Settings → Developer settings → OAuth Apps → New OAuth App**.

| Field                      | Value                                                                  |
| -------------------------- | ---------------------------------------------------------------------- |
| Application name           | WorkSync (dev)                                                         |
| Homepage URL               | your `WEB_ORIGIN`, e.g. `http://localhost:5173`                        |
| Authorization callback URL | `<public address>/api/v1/github/callback` (exact, no slash at the end) |

Click **Register application**, copy the **Client ID**, then **Generate a new client secret** and copy it once (GitHub shows it only once). WorkSync asks GitHub for the scopes `repo write:repo_hook`: read the repositories you can administer and add a webhook to them. (A GitHub App would allow narrower permissions; that is future work.)

### Step 3 — Settings in `.env`

Never paste these into chat, commits or screenshots. `.env` is not committed.

```
GITHUB_CLIENT_ID=<client id>
GITHUB_CLIENT_SECRET=<client secret>
GITHUB_TOKEN_ENCRYPTION_KEY=<32 random bytes, base64>
API_PUBLIC_URL=https://abc-123.trycloudflare.com
REDIS_URL=redis://localhost:6379
```

Create the encryption key with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` and **keep it**: without it saved GitHub tokens and webhook secrets cannot be read (you would disconnect and reconnect). All four GitHub values are required together; the API refuses to start with only some of them. `API_PUBLIC_URL` must be https in production. Optional: `QUEUE_PREFIX` (default `worksync`) separates several environments that share one Redis.

### Step 4 — Start the API and the worker

```powershell
npm run dev          # API, collaboration server, website (as before)
npm run dev:worker   # second terminal: the background worker
```

The worker moves saved webhook events into the queue and processes them (links pull requests to tasks, completes tasks). Without it, deliveries are accepted and saved, but nothing happens until it runs; nothing is lost. You can run several workers.

### Step 5 — Connect and add a repository

1. Sign in as an **Owner or Admin** → **Settings → Integrations → Connect GitHub**. Approve on GitHub. You return to the page and see "Connected as @yourlogin".
2. **Add a repository**, choose the **workspace** it belongs to, click **Add** next to your test repository. WorkSync creates the webhook on GitHub with its own secret.

### Step 6 — Verify (each step has an expected result)

| #   | Do                                                                                                                                               | Expected                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | On GitHub: repository → **Settings → Webhooks**                                                                                                  | One hook to `<public address>/api/v1/webhooks/github/<id>`; its first "ping" delivery has a green tick (HTTP 200)              |
| 2   | Note a task key in WorkSync (for example `WS-12`). On GitHub open a pull request titled `WS-12 Add login` (or from a branch named `ws-12-login`) | Within a few seconds the task shows a **GitHub** section with the pull request ("Open")                                        |
| 3   | In WorkSync: project → **Settings → GitHub** → tick "Complete a task when its pull request is merged"                                            | Setting saved (it is off by default)                                                                                           |
| 4   | Merge the pull request on GitHub                                                                                                                 | The task moves to **Completed**; History says "System"; the project activity shows "GitHub reports pull request #N was merged" |
| 5   | On GitHub: webhook → **Recent Deliveries → Redeliver** the merge delivery                                                                        | Answered 200 and **nothing changes again** (same delivery id is recognised)                                                    |
| 6   | Put a key from a **different workspace's** project in a pull request title                                                                       | No link is created                                                                                                             |
| 7   | **Disconnect** in WorkSync                                                                                                                       | The webhook disappears from the GitHub repository; the app disappears from GitHub → Settings → Applications                    |

### If something does not work

| Symptom                                              | Likely cause and fix                                                                                                                                                                                                       |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "GitHub is not set up on this server"                | One of the four GitHub values is missing in `.env`; restart the API                                                                                                                                                        |
| After approving, "link was not valid or has expired" | Took longer than 10 minutes, the link was used twice, or you were signed in as someone else. Start again                                                                                                                   |
| GitHub says the redirect URI does not match          | The callback URL on the OAuth App must equal `API_PUBLIC_URL` + `/api/v1/github/callback` exactly                                                                                                                          |
| Webhook delivery shows 401                           | The secret on GitHub no longer matches (for example the key in `.env` changed). Remove the repository in WorkSync and add it again                                                                                         |
| Webhook delivery shows 404                           | The repository was removed or switched off in WorkSync, or the tunnel address changed (update `API_PUBLIC_URL`, re-add the repository)                                                                                     |
| Webhook delivery shows 413                           | Body over 2 MB; not expected for pull request events                                                                                                                                                                       |
| Delivery is 202 but nothing happens                  | The worker is not running or cannot reach Redis. Start `npm run dev:worker`                                                                                                                                                |
| A pull request did not complete its task             | The project setting is off; the task was already completed/cancelled or the project is archived; the key is from another workspace; or the merge event arrived before the setting was turned on (merges are acted on once) |

To inspect failures in the database: `SELECT id, type, status, attempts, "lastError" FROM outbox_events WHERE status = 'FAILED';` and `SELECT status, count(*) FROM github_events GROUP BY 1;`. A `FAILED` row is never retried automatically (fix the cause, then set its status back to `PENDING`, set `attempts` to 0 and clear `lastError` to try again; the matching `github_events` row must be set back to `RECEIVED`).

**Revoking access:** disconnecting in WorkSync revokes the token on GitHub. You can also revoke it yourself on GitHub → Settings → Applications → Authorized OAuth Apps; WorkSync then asks you to reconnect on the next call.

## 3e. Deploying the production stack (Phase 15)

`docker-compose.prod.yml` runs the whole application in containers: **web** (nginx: website, compression, caching, proxy for `/api` and `/collab`), **api**, **worker**, **collab**, a one-shot **migrate** job, and PostgreSQL, Redis and MinIO. Design and limits: `DECISIONS.md` ADR-036.

**One replica only.** Run exactly one `api` and one `collab` container. The rate limiter (ADR-015), live rooms and presence (ADR-025) and document rooms (ADR-026) live in each process's memory; a second replica is not supported. Redis-backed sharing for them is not built.

**What you need:** Docker with Compose v2 on Linux, and a **TLS terminator in front** (a load balancer, Caddy, a cloud load balancer, ...). Logins use `Secure` cookies and the API refuses to start in production with an `http://` `WEB_ORIGIN`, so the public address must be `https://`. The terminator forwards to the web container (host port `8080`, bound to `127.0.0.1` by default) and must send `X-Forwarded-Proto: https` and `X-Forwarded-For`; it must also pass WebSocket upgrades (`Upgrade`/`Connection`) for `/api/v1/socket.io` and `/collab`.

1. **Settings.** `cp .env.production.example .env.production` and replace every `CHANGE_ME` (commands for generating values are in the file). `.env.production` is ignored by git. Set `WEB_ORIGIN` to the public https address and `TRUST_PROXY` to the number of proxies between a browser and the API **counting the web container**: `2` for browser → TLS terminator → web container → API, `1` if browsers reach the web container directly. Never `true`. Wrong values are not harmless: too high lets a client choose its own address (rate-limit bypass, false audit entries), too low makes everyone share one rate limit.
2. **Build and start.** `docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build --wait`. Expected: every service `healthy` and `migrate` `Exited (0)`. Check: `docker compose --env-file .env.production -f docker-compose.prod.yml ps -a`.
3. **Updating.** Pull the new code, set a new `WORKSYNC_VERSION`, run the same `up -d --build --wait`. `migrate` applies only new migrations; running it again changes nothing (`docker compose ... run --rm --no-deps migrate` prints "No pending migrations to apply").
4. **Where data lives.** Named volumes `postgres_data`, `redis_data` (queued jobs, append-only file) and `minio_data` (attachments). Back them up; nothing else holds state. Nothing but the web port is published; to inspect the database use `docker compose ... exec postgres psql -U worksync worksync`.
5. **Health.** API `GET /api/v1/health` and `/api/v1/health/ready`; collaboration server `GET /health`; worker `GET :4002/health` (database, Redis, queue worker, recent dispatcher activity; 200 or 503); web `GET /healthz`. Containers report these to Docker, which is why `--wait` works. Logs: `docker compose ... logs -f api` (one JSON object per line, with a request id; cookies, tokens and the Authorization header are redacted).
6. **Checking a deployment** (replace the address): `curl -sI -H 'Accept-Encoding: br' https://your-site/assets/<file>.js` should show `Content-Encoding: br` and `Cache-Control: public, max-age=31536000, immutable`; the same with `gzip`; `curl -sI https://your-site/` and `.../any/page` show `Cache-Control: no-cache`; `curl -sI https://your-site/api/v1/health` shows `Cache-Control: no-store`.
7. **Try it without a real certificate (verification only).** `infrastructure/docker/verify/docker-compose.tls-front.yml` adds a throw-away self-signed TLS front on `https://localhost:8443` (instructions are in its header). Use `WEB_ORIGIN=https://localhost:8443` and `TRUST_PROXY=2`. The browser journey used for Phase 15 is `e2e/deployed/deployed-stack.spec.ts`: `DEPLOYED_URL=https://localhost:8443 npx playwright test -c e2e/playwright.deployed.config.ts` (it registers new people and leaves its data in the stack, so use a stack you can throw away; it is not part of `npm run test:all`).
8. **Behind a network that re-signs https** (some corporate or sandbox networks): set `BUILD_CA_BUNDLE=/path/to/ca.crt` in the shell environment while building; unset, it has no effect. **The database image is built here too** (`postgres` target of the Dockerfile): the official `postgres:16-alpine` image, pinned by digest, plus six operating-system security fixes installed with `apk` (so the first build needs access to Alpine's package repository, `dl-cdn.alpinelinux.org`; the build fails rather than ship an older version). It starts, stores and upgrades data exactly as the official image does; an existing `postgres_data` volume is reused unchanged. In a sandbox with a proxy, `docker build --network host --build-arg HTTPS_PROXY=… --secret id=cabundle,src=…` for the target, then `docker compose up --no-build`.
9. **Not included:** TLS, backups, log shipping, monitoring and alerting, automatic image updates, more than one replica, a dedicated MinIO access key (the API uses MinIO's root credentials).

## 3f. Backup and restore (Phase 16 M2, ADR-040)

**What you get.** A daily, encrypted, checksummed backup of PostgreSQL **and** the stored files, sent to an **offsite S3-compatible service**, and a restore that proves a backup is intact before it touches anything. Recovery point: **24 hours plus the time a backup takes** (a target that `status` and the health check make visible when missed; see "How current is the newest backup" below). Restore time: measured in the drill (`docs/backup-drills/2026-12-07-m2/README.md`: 46 s from empty volumes to a verified application for the drill's small dataset, 16 s of restore per 856 MB of database; yours will differ, so run the drill on your own data).

**What is _not_ in a backup (keep these yourself).**

| Not backed up                         | Why it matters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.env.production` (all secrets)       | A restore needs the same `JWT_ACCESS_SECRET` and `REFRESH_RECOVERY_SECRET` (otherwise everyone is signed out), and `GITHUB_TOKEN_ENCRYPTION_KEY` (without it stored GitHub tokens cannot be read). Keep a copy in a password manager.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **The backup encryption key**         | **Without it every backup is unreadable.** Keep it away from the server and away from the backup destination.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Redis (queues, rate limits, presence) | A restored stack starts with an empty Redis. Outbox rows still `PENDING` are dispatched again; workflow executions that never ran are re-queued by the existing recovery job; **and the worker finds every background message the database says is unfinished** (handed to Redis and not started, waiting for a retry, or `PROCESSING` with a lease that has run out because its worker died) and queues it again under the same job id, about 11 minutes after a Redis loss and about 2 minutes after a worker was killed. Messages that finished (`COMPLETED`) are never repeated. A worker that dies after a handler's effect and before it records completion makes the handler run again; every handler is built to make one effect anyway (ADR-040). Messages unfinished for more than 7 days are not replayed by themselves: list them with `SELECT id, type, status, attempts, "lastError" FROM outbox_events WHERE status IN ('DISPATCHED','PROCESSING') ORDER BY "createdAt";`. Rate-limit counters and presence rebuild themselves. |
| TLS terminator, DNS, the host         | Not part of this repository's stack.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Container images                      | Rebuilt from git (`docker compose ... build`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| MinIO's own settings and users        | Only the objects (attachments) are backed up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| The offsite destination               | Back it up or replicate it with the provider's own features if you need a second copy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### One-time setup

1. **Choose an offsite destination.** Any S3-compatible service in another failure domain: a cloud bucket, or MinIO on **another machine**. The stack's own MinIO is **refused**. (The tool compares host and port; it cannot know that two names point at one server, so do not point a different hostname at the same MinIO.)
2. **Create a credential that cannot delete.** It needs to write, list and read; it must **not** be able to delete objects, so a stolen credential cannot erase your backups. On AWS S3 the allowed actions are `s3:PutObject`, `s3:GetObject`, `s3:ListBucket`, `s3:AbortMultipartUpload`, `s3:ListBucketMultipartUploads` on the backup bucket, and no `s3:DeleteObject`. Where the provider offers versioning or object lock, turn it on. (Untested here: only a throw-away MinIO was available. The drill used that MinIO's root credential.)
3. **Create the encryption key once**: `openssl rand -base64 32`. Store it in your password manager **and** one offline copy. Never put it in the repository or in the destination bucket. If you rotate it, **keep every old key** as long as backups made with it exist: the tool uses one key at a time (set `BACKUP_ENCRYPTION_KEY` to the old key to read an old backup; `list` reports a backup from another key as "made with a different encryption key (key id ...)"). Change `BACKUP_KEY_ID` when you change the key.
4. **Fill in `.env.production`** (the commented `BACKUP_*` block of `.env.production.example`):

| Variable                                                                                 | Required | Meaning                                                                                                                            |
| ---------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY`, `BACKUP_S3_SECRET_KEY` | yes      | The offsite destination. The bucket must exist (or set `BACKUP_S3_CREATE_BUCKET=true`).                                            |
| `BACKUP_ENCRYPTION_KEY`                                                                  | yes      | Base64, 32 or more random bytes. `BACKUP_ENCRYPTION_KEY_FILE` (a path) works too, and the same `_FILE` form for the other secrets. |
| `BACKUP_S3_REGION` / `BACKUP_S3_PREFIX` / `BACKUP_S3_FORCE_PATH_STYLE`                   | no       | Default `us-east-1` / `worksync` / `true`.                                                                                         |
| `BACKUP_KEY_ID`                                                                          | no       | A label for the key (default `k1`), stored in every manifest.                                                                      |
| `BACKUP_SCHEDULE_UTC`                                                                    | no       | Daily time, default `02:30` (UTC).                                                                                                 |
| `BACKUP_VERIFY_AFTER`                                                                    | no       | `true` (default): read every file back before the backup counts. Turn off only if the download cost matters more than certainty.   |
| `BACKUP_RETRY_MINUTES`                                                                   | no       | Wait after a failed run before the next try (default 60).                                                                          |
| `BACKUP_MAX_AGE_HOURS`                                                                   | no       | `status` and the health check report a problem above this age (default 26; must be above 24).                                      |
| `BACKUP_RUN_TIMEOUT_MINUTES`                                                             | no       | A run longer than this is treated as hung: the service exits and Docker restarts it (default 360).                                 |
| `BACKUP_UNHEALTHY_AFTER_FAILURES`                                                        | no       | This many failed attempts in a row make the container `unhealthy` at once (default 2).                                             |

5. **Start it.** `docker compose --env-file .env.production -f docker-compose.prod.yml --profile backup up -d backup`. It makes a first backup right away if there is none newer than the last scheduled time, then one daily. Or run one by hand (also what a host cron job can call): `docker compose --env-file .env.production -f docker-compose.prod.yml run --rm backup backup`.

### Day to day

All commands: `docker compose --env-file .env.production -f docker-compose.prod.yml run --rm backup <command>`.

| Command                      | What it does                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`                       | The backups in the destination: `complete`, `incomplete` (a failed run; unused) or `invalid` (a manifest that does not authenticate; says why).                                                                                                                                                                                                    |
| `verify [id\|latest]`        | Downloads a backup and proves it: sizes, checksums, authentication of every encrypted frame, size and checksum of the contents.                                                                                                                                                                                                                    |
| `status [--max-age-hours N]` | Exit 1 if the newest complete backup is older than `N` hours (default `BACKUP_MAX_AGE_HOURS`, 26). Use it in your monitoring. The `backup` container reports `unhealthy` at the same age (`docker compose ps`).                                                                                                                                    |
| `retention-plan`             | Shows which backups the policy (7 daily + 4 weekly) keeps and which it would remove. **It deletes nothing, and nothing in this tool deletes a backup** (backup-file pruning is deferred, ADR-041). Until then the destination grows by one backup a day: size it, or add a lifecycle rule of your provider that expires files after, say, 35 days. |

Check a backup you have not looked at for a while with `verify latest`, and **practise a restore regularly** (below).

### How current is the newest backup (the 24-hour recovery point)

- **What the number means.** A backup holds the data as it was when the backup **started** (the database is read first). It counts as a recovery point only once it has **finished** (its manifest is written last). So in normal operation the data you could recover is at worst **24 hours plus the time one backup takes** old, at the moment just before the next backup finishes (simulated in `apps/backup/src/daemon.spec.ts`: 24 h 20 min for a 20-minute backup; 26 h 30 min for a 2.5-hour one).
- **It is a target, not a guarantee.** It holds only while backups succeed. If the offsite storage or the backup service is down, the age keeps growing: a 30-hour outage of the destination gave a worst case of 55 hours in the simulation (outage, plus the length of one failed attempt and the retry wait). One backup is made when the problem ends (missed days are not backed up one by one). If the whole host is lost, everything since the newest finished backup is lost.
- **How you find out.** Nothing sends a message by itself (monitoring is not bundled). The container health check is unhealthy when **either** the newest backup is older than `BACKUP_MAX_AGE_HOURS` **or** `BACKUP_UNHEALTHY_AFTER_FAILURES` (2) attempts in a row have failed; one failed attempt that is being retried is shown in the health text (`docker inspect --format '{{json .State.Health}}' <container>`, and the log) but is not yet unhealthy. `status` asks the destination only, so it can apply the age limit but cannot count failures (a failure that uploads nothing leaves nothing behind; it also lists `incompleteSinceLatest`, the runs that failed part-way). Either (a) run `docker compose --env-file .env.production -f docker-compose.prod.yml run --rm backup status` from your monitoring or a daily cron job and alert on exit code 1 (it asks the destination, so it also notices a backup service that is not running at all), or (b) watch `docker compose ps`: the `backup` container turns `unhealthy` when the newest backup is older than `BACKUP_MAX_AGE_HOURS` (26 h by default, i.e. about two hours after a missed 02:30 backup). Docker does not restart or alert on `unhealthy` by itself. `docker compose logs backup` shows each failure and its reason.
- **A stuck run.** If one run does not finish within `BACKUP_RUN_TIMEOUT_MINUTES` (6 hours), the service logs it and exits; Docker restarts it and it backs up again. (Proven against a storage server that accepts a request and never answers: exit 1 at the limit.)

### Restoring (disaster recovery on a new or empty stack)

1. Get the repository at the release you run, and your `.env.production` from your password manager (it must contain the `BACKUP_*` settings and the encryption key).
2. Build the images: `docker compose --env-file .env.production -f docker-compose.prod.yml build`.
3. Start **only the data services, with empty volumes**: `docker compose --env-file .env.production -f docker-compose.prod.yml up -d --wait postgres minio`. (Not a plain `up -d`: the migration job would fill the empty database first, and a restore needs it empty.)
4. Name the restore target in a private file, for example `restore.env` (`chmod 600`, delete it afterwards):
   ```
   RESTORE_DATABASE_URL=postgresql://worksync:<POSTGRES_PASSWORD>@postgres:5432/worksync
   RESTORE_S3_ENDPOINT=http://minio:9000
   RESTORE_S3_BUCKET=<S3_BUCKET>
   RESTORE_S3_ACCESS_KEY=<MINIO_ROOT_USER>
   RESTORE_S3_SECRET_KEY=<MINIO_ROOT_PASSWORD>
   ```
5. Check first: `docker compose --env-file .env.production --env-file restore.env -f docker-compose.prod.yml run --rm backup restore latest --dry-run` (verifies the backup and the target; restores nothing).
6. Restore: the same command without `--dry-run`. To use an older backup, replace `latest` with its id from `list`.
7. Start everything: `docker compose --env-file .env.production -f docker-compose.prod.yml up -d --wait`. The migration job must report **"No pending migrations to apply."** (if you run a newer release than the backup, it applies the newer migrations, as for any upgrade).
8. Verify: sign in as a person who existed, open a task with an attachment and download it. Delete `restore.env`. Re-enable the backup service.

**If something fails.** The tool tells you which stage: _verification failed_: the backup is damaged or the key is wrong, nothing was changed, pick another id (`restore` never falls back silently: `latest` fails if the newest backup is damaged); _target not empty_: you are aiming at data you did not mean to replace (the flags `--allow-non-empty`, and for the stack's own database or bucket also `--replace-live-data`, exist for a deliberate replacement; stop the application first); _database restore failed_: the database was **not** changed (single transaction), fix the cause and run again; _file restore failed after the database was restored_: run the same command with `--only files --allow-non-empty --replace-live-data` (adds or overwrites files, deletes none, safe to repeat).

**Never test a restore on production.** Use a second stack: `infrastructure/backup/drill/restore-drill.sh all` builds one, restores into it and compares everything (needs Docker, Playwright's Chromium and about four minutes; it generates its own throw-away secrets and a second MinIO as the offsite destination, and removes everything afterwards). Evidence of the 2026-12-07 run: `docs/backup-drills/2026-12-07-m2/` (and the repeat on the patched image: `docs/backup-drills/2026-12-07-m2-followup/drill-rerun/`).

## 3g. Data retention (Phase 16 M3, ADR-041; step S2: completed outbox rows can be pruned, off by default, and nothing runs it yet)

Some tables only grow: finished outbox messages and old refresh tokens. ADR-041 sets what may be pruned and when; **today (steps S2 and S4) only finished outbox messages can be pruned, only when you switch deletion on, and nothing starts a run yet** (no schedule and no command; the schedule is a later step). Refresh tokens are not pruned yet (step S3). What will be pruned, once the later steps are approved and switched on:

| Data                                                                                            | Rule (approved)                                                                                                                           |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Outbox messages                                                                                 | Only `COMPLETED` ones, and only when finished more than 30 days ago. `PENDING`, `DISPATCHED`, `PROCESSING` and `FAILED` are never pruned. |
| Refresh tokens                                                                                  | A whole family, only when **every** token in it has been expired for more than 30 days.                                                   |
| Audit logs                                                                                      | Kept indefinitely.                                                                                                                        |
| Everything else (`github_events`, `workflow_executions`, notifications, activity, backup files) | Not pruned; deferred. They keep growing.                                                                                                  |

Settings (all optional; the values shown are the defaults; the periods can be lengthened but not set below 7 days):

```
RETENTION_OUTBOX_COMPLETED_DAYS=30
RETENTION_REFRESH_GRACE_DAYS=30
RETENTION_BATCH_SIZE=1000
RETENTION_MAX_ROWS_PER_RUN=10000
RETENTION_DELETE_ENABLED=false
```

Refresh-token families are always handled **whole**: a family that does not fit into what is left of a run is left for a later run, and a family larger than `RETENTION_MAX_ROWS_PER_RUN` is never pruned (it is reported as oversized; a person must decide, for example by raising the cap, up to 100,000). A run never removes more than `RETENTION_MAX_ROWS_PER_RUN` rows in total.

Retention must not overlap a backup or a restore. Two things enforce this. First, a **maintenance lock inside the database** (ADR-041, decision 11(a), revised in step S4R): a backup and a restore hold one PostgreSQL advisory lock for the whole operation, and every retention delete batch takes the _same_ lock as a transaction-scoped lock inside the very transaction that deletes (so it is held exactly as long as the delete can still change anything, and the database releases it by itself when that transaction ends, however it ends). A retention batch that finds it taken deletes nothing, rolls back and the run records `stopped`; a backup or restore that finds it taken waits up to `BACKUP_LOCK_WAIT_SECONDS` (default 300, from 0 to 3600) and then fails with a clear message. A second, separate lock keeps two retention runs apart (the later one records `skipped`). If a connection dies, the database releases its locks by itself, so a crash leaves nothing stuck. Do not run an older retention build (before step S4R) next to a newer one with deletion on. Second, as a backstop, retention looks at the database's sessions for `pg_dump` and `pg_restore`. If the application connects with a restricted database role (not a superuser), grant it `pg_read_all_stats` (`GRANT pg_read_all_stats TO <role>;`, read-only statistics): without it, any session of another role makes the answer "unknown" and retention would apply nothing until that session ends. The shipped compose files use one role for the application and the backup, which sees everything.

**`RETENTION_DELETE_ENABLED`** is the switch for deletion. It is `false` unless it is exactly `true`; any other value (`yes`, `1`, `TRUE`, an empty value) stops the application at start-up, so a typo cannot turn deletion on. It is read once, when the process starts. With it off, a request to delete is refused and recorded. With it on, a deleting run removes only `COMPLETED` outbox rows older than `RETENTION_OUTBOX_COMPLETED_DAYS` (exactly that age is kept), at most `RETENTION_BATCH_SIZE` per statement and `RETENTION_MAX_ROWS_PER_RUN` per run; it writes a `started` audit entry before the first delete (and deletes nothing if that cannot be written), checks for a running `pg_dump` or `pg_restore` before the run and between batches (it stops when it sees one or cannot tell), and writes a final entry. Every run (counting or deleting) writes `retention.run` entries to the audit log with counts and settings only; they hold no organization, user, id or message content. A deleted row can only come back from a backup. **Do not switch deletion on in a deployment until a backup and a restore have been verified with the rebuilt backup image** (the backup image carries the lock code of step S4): a run must never overlap a backup or a restore, and the lock only protects when both sides run the new code. Two deleting runs at once are prevented by the same lock (one proceeds, the other is recorded as `skipped`).

## 4. AI setup (optional)

AI summaries and the written explanation of project risks are **off until you add a key**. Everything else in WorkSync works without it, and the risk list itself is measured from your data without any AI.

1. Create an API key in your Anthropic account (console). **Never paste the key into the WorkSync web app, into chat, into a commit or into an issue.**
2. Add it to the **server** `.env` only:
   ```
   ANTHROPIC_API_KEY=your-key-here
   ```
   Optional settings (defaults shown): `AI_MODEL` (a model your key may use), `AI_TIMEOUT_MS=30000`, `AI_MAX_OUTPUT_TOKENS=700`, `AI_USER_REQUESTS_PER_10_MIN=20`, `AI_ORG_REQUESTS_PER_HOUR=200`, `ANTHROPIC_API_URL=https://api.anthropic.com`. See `.env.example`.
3. Restart the API. The browser never receives the key; it only learns whether AI is on.
4. Check: open a project overview. With a key, the "AI summary" panel shows **Summarize this project**; without one it says AI is not set up. Nothing is sent to the provider until someone clicks.

What is sent: only counts, titles and short text of the records the person asking may already read (project, sprint or task), inside a fixed template, with people counted but not named. Chat messages, documents and attachments are never sent. What WorkSync stores about a request: who asked, when, which kind, the model, token counts and a short error code, **never the question or the answer** (table `ai_requests`).

If it does not work: a 503 "not configured" means the key is missing in the server environment (restart after editing `.env`); "took too long" means the provider did not answer within `AI_TIMEOUT_MS`; "used all your AI requests" is the per-person limit (wait a few minutes or raise `AI_USER_REQUESTS_PER_10_MIN`).

## 4b. Environment variables (planned)

All settings live in `.env` (never committed). `.env.example` documents each variable; the production stack uses `.env.production` (`.env.production.example`, see section 3e). Settings added in Phase 15: `TRUST_PROXY` (how many proxies sit in front of the API; default off), `WORKER_HEALTH_PORT` / `WORKER_HEALTH_ADDRESS` (the worker's health endpoint; port `0` turns it off), `LOG_LEVEL` for the collaboration server. In production the API also refuses an `http://` `WEB_ORIGIN` and `COOKIE_SECURE=false`. A full reference table will be added in Phase 17 (final documentation).

## 5. Troubleshooting

- **Port already in use:** another program uses 5432/6379/4000/5173. Stop it or change the port in `.env`.
- **Docker not running:** open Docker Desktop first.
