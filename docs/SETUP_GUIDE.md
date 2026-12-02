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

## 2b. Known limitation: object storage (MinIO) is temporarily disabled

File storage (S3-compatible) was planned to use MinIO. The official `minio/minio` image is **no longer published on Docker Hub** (MinIO stopped distributing community images in October 2025), so `docker compose up` failed when pulling it.

What we did:

- The `minio` service is still in `docker-compose.yml` but sits behind the Compose profile `object-storage`, so it is **skipped by default**. Nothing was deleted.
- `docker compose up -d` now starts only **PostgreSQL** and **Redis**.
- Impact: none until file uploads are built (task attachments, chat files — Phase 5 and 7). Phases 1–4 do not need object storage.
- Decision pending: choose a maintained S3-compatible replacement before Phase 5 (tracked in `DECISIONS.md`, ADR-013). The app will talk to storage through the standard S3 API, so swapping providers does not change application code.

Do **not** run `docker compose --profile object-storage up` yet; it will fail on the missing image.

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

Success looks like two coloured log streams, `[api]` ending with "WorkSync API listening on http://localhost:4000/api/v1" and `[web]` showing `Local: http://localhost:5173/`.

- Website: open http://localhost:5173 and click **Get started** to create an account.
- API health check: http://localhost:4000/api/v1/health/ready should show `{"status":"ok","database":"up"}`.

Press `Ctrl+C` in the terminal to stop both. To run only one, use `npm run dev:api` or `npm run dev:web`.

Postgres runs on 5432 and Redis on 6379 (MinIO is disabled for now, see 2b). The browser only talks to port 5173; Vite forwards `/api` requests to the API on 4000, so login cookies work exactly as they will in production.

## 3b. Running the tests

```powershell
npm test
```

Unit and component tests for the API and the website. Expected: `Tests: 20 passed` (API) and `Tests  19 passed` (web).

```powershell
npm run test:e2e
```

End-to-end tests. They automatically create and use a separate database called `worksync_test`, so your real data is never touched. Expected: `Tests: 38 passed`. Docker (Postgres) must be running.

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
