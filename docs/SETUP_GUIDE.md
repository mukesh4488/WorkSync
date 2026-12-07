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

To inspect failures in the database: `SELECT id, type, status, attempts, "lastError" FROM outbox_events WHERE status = 'FAILED';` and `SELECT status, count(*) FROM github_events GROUP BY 1;`. A `FAILED` row is never retried automatically (fix the cause, then set its status back to `PENDING` and clear `lastError` to try again; the matching `github_events` row must be set back to `RECEIVED`).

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
8. **Behind a network that re-signs https** (some corporate or sandbox networks): set `BUILD_CA_BUNDLE=/path/to/ca.crt` in the shell environment while building; unset, it has no effect.
9. **Not included:** TLS, backups, log shipping, monitoring and alerting, automatic image updates, more than one replica, a dedicated MinIO access key (the API uses MinIO's root credentials).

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
