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

End-to-end tests. They automatically create and use a separate database called `worksync_test`, so your real data is never touched. Expected: `Tests: 251 passed`. Docker (Postgres **and MinIO**) must be running; attachment tests use a separate bucket, `worksync-test-files`, that is emptied before each run.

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

## 4. Environment variables (planned)

All settings live in `.env` (never committed). `.env.example` documents each variable. A full reference table will be added in Phase 16.

## 5. Troubleshooting

- **Port already in use:** another program uses 5432/6379/4000/5173. Stop it or change the port in `.env`.
- **Docker not running:** open Docker Desktop first.
