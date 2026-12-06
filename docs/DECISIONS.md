# WorkSync — Technical Decisions

Each decision is recorded as an ADR (Architecture Decision Record): what we chose, why, and what we gave up.
Status: **Accepted** unless stated otherwise. Date format: YYYY-MM-DD.

---

## ADR-001 — Modular monolith (2026-12-01)

**Decision:** One NestJS API with clean internal modules. Only the collaboration server and the worker run as separate processes.
**Why:** A monolith is far easier to build, debug and deploy. Collaboration (long-lived WebSockets) and workers (CPU/queue work) scale differently, so they are separate.
**Trade-off:** Modules must never import each other's internals. They talk through exported services/events so they can be split into services later.

## ADR-002 — npm workspaces (not pnpm) (2026-12-01)

**Decision:** Use npm workspaces for the monorepo.
**Why:** npm is already installed; fewer NestJS/Windows hoisting problems; nothing extra to learn.
**Trade-off:** Slower installs than pnpm. Can migrate later.

## ADR-003 — Shared `packages/database` (2026-12-01)

**Decision:** Prisma schema, migrations and client live in `packages/database`, not in `apps/api`.
**Why:** `api`, `worker` and `collaboration` all need the database.

## ADR-004 — Hocuspocus as the Yjs server (2026-12-01)

**Decision:** `apps/collaboration` uses Hocuspocus (a Yjs WebSocket server library). Socket.IO is still used for chat, notifications, presence and live board updates.
**Why:** It provides `onAuthenticate` (permission check before joining), `onLoadDocument` / `onStoreDocument` (persistence) and reconnect handling, so we do not hand-write the Yjs sync protocol.
**Trade-off:** One extra dependency beyond the listed stack (approved by project owner).

## ADR-005 — Authentication design (2026-12-01)

**Decision:**

- Passwords hashed with **Argon2id**.
- **Access JWT** (15 min) + **refresh token** (7–30 days, random, **stored hashed**, rotated on every use, reuse detection; a refresh whose answer was lost can be repeated safely with a one-time recovery key, ADR-035 point 9).
- Both in **HTTP-only, Secure, SameSite=Lax** cookies. Tokens never reach JavaScript.
- **CSRF:** SameSite cookies + strict `Origin` header check on state-changing requests + custom header (`X-Requested-With`) required.
- Rate limiting on auth routes (NestJS Throttler, Redis-backed).
  **Why:** Cookie auth avoids XSS token theft; rotation limits damage from a stolen refresh token.

## ADR-006 — Tenant isolation (2026-12-01)

**Decision:** Every tenant-owned table has an `organizationId` column (indexed). Access is enforced by (1) a global auth guard, (2) a `MembershipGuard` that loads the caller's role in the target organization, (3) services that **always** filter by `organizationId`. Cross-tenant tests are mandatory per module.
**Why:** The worst possible bug is cross-tenant data leakage; central enforcement beats remembering filters.
**Future option:** PostgreSQL Row-Level Security as a second safety net.

## ADR-007 — Roles are organization-level (2026-12-01)

**Decision:** Role lives on `OrganizationMember` (Owner, Admin, Project Manager, Developer, Member, Viewer). `ProjectMember` only decides who belongs to a project. `WorkspaceMember` is omitted for now.
**Why:** Simpler permission model; fewer join tables. Can be added later if per-workspace roles are needed.

## ADR-008 — Workflows stored as validated JSON (2026-12-01)

**Decision:** Triggers, conditions and actions are JSON on `Workflow`, validated by Zod schemas in `packages/shared`. Executions and logs are real tables.
**Why:** The shape of each action differs; separate tables add joins without adding safety. Zod gives the same validation.

## ADR-009 — Outbox pattern for events (2026-12-01)

**Decision:** Domain events (task updated, PR merged, …) are written to an `OutboxEvent` table **in the same database transaction** as the change. A dispatcher moves them to BullMQ. Workflow executions have a unique idempotency key `(workflowId, eventId)`.
**Why:** No lost events if the server crashes; no double execution on retry.

## ADR-010 — Threads and comments (2026-12-01)

**Decision:** A thread reply is a `Message` with `parentId`. Task comments and document comments are separate tables.
**Why:** Real foreign keys keep data valid; no polymorphic "type + id" columns.

## ADR-011 — Secrets and tokens (2026-12-01)

**Decision:** GitHub OAuth tokens are encrypted at rest (AES-256-GCM, key from environment) and never returned by any API. All secrets come from environment variables; `.env` is git-ignored; `.env.example` is committed.

## ADR-014 — Pinned versions: NestJS 11 and Prisma 7.10 (2026-12-02)

**Decision:** Use NestJS **11.x** (not 12) and Prisma **7.10.1** (not the 8.0 release candidate that npm tags `latest`).
**Why:** NestJS 12 is a new ESM-only major release; 11 is the mature, widely documented line our security code is built on. Prisma's `latest` tag currently points to a release candidate; 7.10.1 is the newest stable.
**Trade-off:** We will need a planned upgrade later. Revisit at Phase 14 (quality) or when 8.0 is stable.
**Prisma 7 notes:** the client is generated into `packages/database/src/generated` (git-ignored, rebuilt by `npm run build`), connects through the `pg` driver adapter, and `datasource.url` lives in `prisma.config.ts`.

## ADR-015 — Rate limiting storage (2026-12-02) — Status: ACCEPTED LIMIT (one API replica; decided in Phase 15)

**Decision:** `@nestjs/throttler` with its default in-memory store. Limits: 100 requests/min/IP globally; 10/min on login and register; 5/min on account deactivation.
**Why:** Correct for a single API process and avoids an extra dependency.
**Phase 15 outcome (2026-12-06):** the deployment runs **exactly one API replica**, so the in-memory store is correct there and was **not** replaced. Running more than one API replica is **not supported**: each replica would count separately (the real limit would be N times higher) and the limiter would also need a shared view of client addresses (`TRUST_PROXY`, ADR-036). Supporting several replicas needs a Redis-backed throttler store (Redis is already part of the stack) and the Socket.IO Redis adapter (ADR-025); neither is built, and `docker-compose.prod.yml` does not offer a way to scale `api`.

## ADR-016 — Request validation with Zod (2026-12-02)

**Decision:** Validate input with Zod schemas defined in `packages/shared`, applied by a small `ZodValidationPipe`, instead of class-validator DTO classes.
**Why:** One schema serves both the backend and the frontend forms (React Hook Form + Zod), so rules cannot drift apart. Unknown fields are rejected on strict schemas (stops mass-assignment, e.g. trying to set `isActive` via profile update).

## ADR-017 — Frontend foundations (2026-12-02)

**Decisions:**

- **Same-origin API via Vite proxy.** In development the browser talks only to `localhost:5173`; Vite forwards `/api` to the API. Cookies stay first-party and behave like production behind one domain.
- **Shared package consumed as TypeScript source** in the web app (Vite alias to `packages/shared/src`), so no build step is needed in the browser.
- **Refresh tokens are single-use**, so the client serialises refreshes: one at a time per tab (shared promise) and across tabs (Web Locks API).
- **The logged-in user is provided by React context inside `RequireAuth`**, not read from the query cache by each screen. This makes it impossible to render a private screen in a logged-out state during sign-out.
- **No pretend features:** unbuilt screens render an explicit "Coming later" page (from one config file, `nav-config.ts`) and unavailable controls are disabled with a stated reason.
- **Light theme only** for now; colours are CSS variables so a dark theme can be added later.
- **shadcn/ui via its CLI** (components copied into `src/components/ui`). The CLI wrongly added an unrelated `cn` npm package and rewrote imports to it; we reverted to our own `@/lib/utils` and removed the package. After any future `shadcn add`, check `package.json` and imports for stray packages.

## ADR-018 — Invitations by secret link, not by email address alone (2026-12-02)

**Problem:** There is no email delivery yet, and registration does not verify email ownership. If "any account with the invited email may accept", an attacker could register with someone else's email address and take their invitation.
**Decision:** An invitation carries a random 256-bit secret. The inviter sees the link once and shares it. Only the SHA-256 hash is stored. To accept, the person needs the secret **and** an account whose email equals the invited email. Links are single-use, expire after 7 days and can be revoked. All "not usable" cases return the same 404.
**Trade-off:** Inviters must send the link themselves until email delivery exists (Phase 11). There is deliberately no "my pending invitations" list.

## ADR-019 — Role hierarchy for managing members (2026-12-02)

**Decision:** Roles have ranks (Owner 6 … Viewer 1). A person may change or remove only members ranked strictly below them, and may only grant roles strictly below their own. `OWNER` is not assignable; ownership moves only through the password-protected transfer. This lives in `packages/shared` (`canManageMember`, `assignableRoles`) so the API enforces it and the UI hides what the user cannot do.
**Why:** Prevents privilege escalation (an Admin cannot create Admins, demote the Owner or remove another Admin) without a complicated permission matrix.
**Related (ADR-007):** roles remain organization-level; no per-workspace roles yet.

## ADR-020 — Organization URLs and tenant isolation in the UI (2026-12-02)

**Decision:** All organization pages live under `/o/:orgSlug/…`. The slug is resolved only against the list of organizations the user belongs to, so an unknown or foreign address shows "not found" and never confirms existence. API routes use the organization's UUID and the server-side `MembershipGuard`; the slug is never trusted by the API. Slugs are generated from the name (safe characters only, random suffix on collision) and never change.
**Also:** the last-used organization and selected workspace are remembered in `localStorage` (ids/addresses only, cleared on sign-out); the server re-checks access to whatever they point at.

## ADR-021 — Project and task model (2026-12-02)

**Decisions (and where they differ from the first design):**

- **Access is by organization role, not per project.** Everyone in the organization can read every project; Project Managers and above create/edit/archive projects; everyone except Viewers works on tasks. `ProjectMember` is a _roster_ ("who works on this"), not an access list. Why: simpler and safer to reason about; per-project permissions can be added later without changing tables.
- **Tasks are deleted for real (hard delete), not soft-deleted.** Soft deletes force every query to remember a filter (a classic leak). The deletion is recorded in the project activity feed with the key and title.
- **Labels belong to one project** (not the organization), so a label can never be attached to another project's task.
- **Dates without a time of day** (`start`, `due`) are stored as SQL `date` and sent as `YYYY-MM-DD`; "overdue" compares against today's UTC date.
- **`Activity` table (project timeline) added now; the `OutboxEvent` table is postponed to Phase 10**, when the workflow engine needs it (adding it earlier would be unused code).
- **Archived projects are read-only everywhere** (409 Conflict), and a project can only be deleted after archiving it and retyping its name.
- **Subtasks are one level deep**, live in the same project, and count as tasks in statistics.
- **Dependencies** are "blocked by" links inside one project; circular chains (direct or indirect) are refused. A blocker that is Completed or Cancelled no longer blocks. The "Blocked" flag is informational; it does not stop status changes (the workflow engine may add rules later).
- **History records the field, old and new value**; long text (descriptions) only records that it changed.

## ADR-022 — Kanban ordering and the board (2026-12-02)

**Decision:** Each task has a numeric `position`; a column shows tasks in ascending order. Dropping a card between two others gives it the average of its neighbours; if neighbours get closer than 1e-6 the column is renumbered (1000, 2000, …). The **server** decides positions: the client sends only "put it in column X after task A (or before task B)"; the client's own estimate is shown immediately and replaced by the server's answer. `afterTaskId` wins over `beforeTaskId`, so a stale client cannot produce nonsense. A task whose status changes through the task panel goes to the bottom of its new column.
**Drag and drop** uses dnd-kit with pointer and keyboard sensors. The drop target is chosen by "what is under the pointer" (a card beats its column), falling back to "closest corners" only for keyboard dragging; the default rule alone dropped cards into the neighbouring column.
**Trade-off:** a column loads up to 200 tasks at once (documented limitation).

## ADR-023 — Search wildcards (2026-12-02)

**Decision:** User-typed search text is escaped (`%`, `_`, `\`) before use in a "contains" search. Prisma passes the text to SQL `LIKE` unchanged; without escaping, searching for `%` matched everything (found by an end-to-end test). Queries were already parameterized (no SQL injection); this fixes search correctness.

## ADR-036 — Deployment packaging: one entrance, one replica, hardened containers (2026-12-06)

**Decision (in plain English).**

1. **Layout.** One `infrastructure/docker/Dockerfile` with five targets (`api`, `worker`, `collab`, `migrate`, `web`) and one `docker-compose.prod.yml`. `docker compose up -d --wait` builds and starts everything in order: PostgreSQL, Redis and MinIO become healthy → the `migrate` job applies the database migrations and exits → API, worker and collaboration start → the web server starts once the API and collaboration server answer. The existing development `docker-compose.yml` is unchanged.
2. **One replica of each service.** One API, one worker, one collaboration server. Rate limiting (ADR-015), Socket.IO rooms and presence (ADR-025) and Hocuspocus document rooms (ADR-026) are per-process. Scaling out is **not supported** and nothing in the Compose file suggests it. The worker is safe to run twice by design (jobs are claimed with `SKIP LOCKED`), but only one is deployed.
3. **The web container is the only public entrance** (nginx 1.24 from Ubuntu 24.04, because its package set includes Brotli modules; the official nginx image has none). It serves the built website and proxies `/api/` (REST and Socket.IO, including WebSocket upgrades) and `/collab` (WebSocket, prefix removed). It listens on 8080 as the unprivileged user `www-data`. **TLS is not terminated there:** an external load balancer or TLS terminator is required, and it must send `X-Forwarded-Proto: https`. Compose publishes the port on `127.0.0.1` by default. PostgreSQL, Redis and MinIO publish **no** ports and sit on a Compose network marked `internal` (no route to the outside world).
4. **Compression and caching (roadmap requirement, verified on the running stack).** gzip and Brotli (level 5, text types: JS, CSS, HTML, JSON, SVG, XML, manifest; minimum 256 bytes) for static files and for proxied API JSON; `Vary: Accept-Encoding` is added. `/assets/*` (hashed names): `Cache-Control: public, max-age=31536000, immutable` (a missing asset is a real 404, never the app shell). `index.html`, every other static file and the single-page fallback: `Cache-Control: no-cache`. `/api/`: `Cache-Control: no-store`, whatever the application sends is replaced, `proxy_cache` is off. A **feasibility spike** was run first (nginx + the Ubuntu Brotli modules, static and proxied dynamic JSON, round-trip decompression, `br`/`gzip`/`identity` negotiation) and passed before this choice was made.
5. **Content-Security-Policy and a one-line web change.** The web server sends a strict policy (scripts only from the site, no `unsafe-eval`, connections only to the site). Zod's validator compiler tests `new Function()` on startup, which the policy reports as a violation on every page load. `apps/web/src/lib/zod-config.ts` turns that compiler off (`jitless`), so the policy is clean (zero violations on every main page in a real browser) at the cost of slightly slower validation. `style-src` keeps `'unsafe-inline'` (inline style attributes and injected styles were not audited, so it was not tightened).
6. **Client addresses (`TRUST_PROXY`).** Behind a proxy every request reaches the API from the proxy's address, which would make the rate limit shared by everyone and the audit log useless. `TRUST_PROXY` is the **number of proxies in front of the API** (or `loopback`/`linklocal`/`uniquelocal`, or a list of addresses or CIDRs); the default is off. `true` and any unknown word are refused at startup, because they would trust forged `X-Forwarded-For` headers. The web container counts as one proxy (`TRUST_PROXY=1` if browsers reach it directly, `2` behind one load balancer). A value that is too high lets clients choose their own address; too low makes everyone share one limit.
7. **Production settings are checked at startup** (the process refuses to start): an `https://` `WEB_ORIGIN`, `COOKIE_SECURE` not `false`, a real `JWT_ACCESS_SECRET` and `REFRESH_RECOVERY_SECRET`.
8. **Health checks.** API: `GET /api/v1/health` (alive) and `/api/v1/health/ready` (database answers). Collaboration server: `GET /health` (database `SELECT 1`; 200 or 503). Worker: it has no web server of its own, so it serves `GET /health` on port 4002 (200 or 503) that checks the database, Redis, that the queue worker is running, and that the outbox dispatcher has completed a round recently (30 s, or 30 poll intervals if longer). Web: `GET /healthz` (answers without touching other services). Every container has a `HEALTHCHECK` and Compose waits on them.
9. **Logging.** API and worker (pino) and the collaboration server (a small JSON logger, `apps/collaboration/src/logger.ts`) write one JSON object per line to stdout with a `service` field; the web server writes JSON access lines with a request id. Request ids are accepted from `X-Request-Id` or created by nginx and reach the API. Cookies, the `Authorization` header, `Set-Cookie` and the refresh recovery key are redacted; nginx never logs cookies, authorization headers or query strings. The `migrate` job prints the Prisma CLI's plain text. Node prints one `pg` deprecation warning at start (plain text, from a library) in the API and worker.
10. **Migrations.** A separate `migrate` container runs `prisma migrate deploy` (applies only missing migrations; a second run changes nothing) with the full `node:22-bookworm` image, because the Prisma schema engine needs OpenSSL, which the slim image lacks. The services wait for it to finish successfully. Migrations never run inside the API container.
11. **Container hardening.** The four application containers (`api`, `worker`, `collab`, `web`) run as unprivileged users (`node`, `www-data`) with a read-only root filesystem (`/tmp` is a tmpfs), **all** Linux capabilities dropped and `no-new-privileges`. The other services are **not** hardened that way: PostgreSQL and Redis (official images) start as root and drop to their own user, MinIO runs as the non-root user 65532 from its image, and the one-shot `migrate` job runs as `node`; none of these four has a read-only root filesystem, dropped capabilities or `no-new-privileges` (a possible later hardening step). All images use digest-pinned bases, and no image holds secrets or `.env` files (settings arrive as environment variables when the container starts; `.dockerignore` excludes them). Redis requires a password and keeps an append-only file so queued jobs survive a restart.
12. **Object storage image.** `cgr.dev` is unreachable from the build environment, so Phase 15 verified the same publisher's image on Docker Hub, `chainguard/minio`: MinIO `RELEASE.2026-11-23T00-10-37Z` (same release as ADR-013), `linux/amd64`, user 65532, pinned in `docker-compose.prod.yml` as `chainguard/minio@sha256:7cba7a29…2589`. The S3 round trip and the attachment end-to-end tests pass against it, including the tests that read the stored keys back from MinIO's bucket listing to prove that keys are generated and kept under the owning organization's prefix. Its digest is different from the `cgr.dev` digest in the development `docker-compose.yml` (that pin was **kept** as it was); the two were not compared byte for byte, only by release number and behaviour. Never a moving tag.

**Verified on the running stack (details in `IMPLEMENTATION_STATUS.md`):** empty-database migration and an unchanged second run; header checks for gzip, Brotli, immutable assets, `no-cache` pages and `no-store` API; a full browser journey over https (register, organization, project, task through the interface; live board update; worker automation with a live notification; an attachment stored in and read back from MinIO; two browsers editing one document through `/collab`); restart of the worker, Redis, API and collaboration server without losing the session or the queued job; JSON logs without cookie, token or secret values.

**Known limits.** One replica of each service (above). No TLS inside the stack. The API uses MinIO's root credentials (a dedicated access key and policy would be better). Ubuntu's nginx is 1.24 (security fixes follow Ubuntu's updates; the base image is pinned by digest, so updates are deliberate). Brotli on dynamic JSON that mixes secrets with attacker-chosen text can in theory enable BREACH-style attacks; the API's tokens are in HttpOnly cookies and not in response bodies, and the CSRF header is required, but this has not been analysed further. The Node images are about 900 MB because the lock file pulls the Prisma CLI and TypeScript in as optional peers. A build behind a TLS-intercepting proxy needs the optional `BUILD_CA_BUNDLE` (the Dockerfile and Compose file handle it without effect when unset). Real-browser verification used Chromium only. Not verified: other browsers' handling of the `connect-src 'self'` WebSocket rule (needs a browser that implements CSP3), a TLS terminator other than the throw-away one in `infrastructure/docker/verify/`, ARM images, a long soak run.

## ADR-035 — Testing strategy: inventory over lists, real chains, honest test doubles (2026-12-06)

**Decision (in plain English).**

1. **Protection is checked from what the application really registers, not from a list someone keeps.** `route-inventory.e2e-spec.ts` reads every route (method, path, guards, permission, public and CSRF flags) from the running app and compares it with short, reviewed lists of exceptions (public routes, CSRF exemptions, user-level routes, any-member routes, read-level mutations). A new route that forgets `MembershipGuard`, a permission, or is accidentally public fails the test until a person reviews and lists it. The same test then calls every private route as an anonymous caller (401), with a wrong CSRF header or a foreign origin (403), as a non-member (the same "Organization not found" 404, also for organizations that do not exist) and as every role that lacks the route's permission (403). Mutating routes are only sent calls the guards must reject, so nothing changes. Mutation checks confirmed that dropping a permission, weakening it to read-only, making a route public, removing the CSRF or origin check, or answering outsiders differently each fail the suite.
2. **Real chains, not only parts.** `cross-service.e2e-spec.ts` runs signed webhook → pipeline → outbox → Redis queue → worker → workflow → task change → outbox → worker → notification → what the person reads through the API, including a workflow that really fails, a duplicate delivery, and Redis being unreachable then back.
3. **Test doubles say what they do not prove.** Object storage in tests is a real MinIO when `S3_ENDPOINT` is configured and an in-process S3-compatible double otherwise (`test/fake-s3.ts`, no dependency); its file header lists what it cannot verify. Real-MinIO verification stays a release requirement (`SETUP_GUIDE.md` 3b). The same idea applies to the GitHub and AI fakes.
4. **Never weaken a check to get green.** A failing security test is a defect to fix in the code, or, if the test was wrong, a reviewed change to the test with the reason written next to it.

5. **Browser tests run a whole separate stack.** `e2e/` (Playwright, one dev dependency, `@playwright/test` pinned to the installed browser build) starts the API, the background worker, the collaboration server and the built website on their own ports against their own database, recreated each run. Test data is made through the real API with unique names, so tests are independent; the journey under test is always driven through the page. No arbitrary sleeps: every wait is an assertion on something visible. An access token's expiry is reproduced by putting a correctly signed, already-expired token in the cookie (waiting 15 real minutes is not an option), which is exactly what the server sees. Mutation checks (refresh broken in the web client; the "New task" button shown to viewers) each fail the browser suite.

6. **Performance is guarded by counting, not timing.** `performance.e2e-spec.ts` spies on the database driver and compares the statements an endpoint issues for 20 and for 400 rows: a count that grows with the data (an N+1) fails, and so does passing a per-endpoint budget or returning more bytes or rows than the written cap. Seconds are never asserted, so the guard cannot flake on a slow machine. One endpoint is allowed bounded growth and says why: the unread-notification count checks access once per unread row it reads (at most 100 rows are read; the number shown stops at 99, "99+"). Measured: about 104 statements for 100 task-assignment notifications. Chat-mention notifications need two queries per row, so about twice as many; that figure is estimated from the code and is not measured or tested.
7. **Responsive checks assert behaviour, not pixels.** At phone, tablet and laptop widths, no page scrolls sideways, the navigation is reachable and actions are not clipped. A check waits for CSS animations to finish rather than sleeping. This found one real defect (the document toolbar overflowed a phone), fixed with a wrapping row.
8. **Stability means three consecutive clean full runs, and a flake is a finding.** The first stability round had one browser failure. It was traced (logs plus the `refresh_tokens` rows) to the test, which reloaded a page that was still making requests: one of them could start a refresh, the reload cut the answer off, and the server had already replaced the refresh token. The fixture now closes the page before the token is expired (no sleeps, same assertions), and 160 repeats pass. The same trace exposed a product weakness (below), kept as a visible expected-failure test rather than hidden.
9. **A lost refresh answer is recovered by an idempotent refresh (approved and built; no grace window).** Refresh tokens are replaced on every refresh, and an already-replaced token still ends the session and revokes the whole family (theft protection, ADR-005). That used to mean a tab reloaded or closed, a dropped network, or two requests racing at the moment of a refresh left the browser with a dead token and signed the person out. Now:
   - **Client.** Before each refresh the page makes a random one-time **recovery key** (16 bytes from `crypto.getRandomValues`, base64url) and **saves it in `localStorage` before sending the request**, then sends it in the `X-Refresh-Recovery-Key` header. It deletes the key when an answer arrives (success, or 401/403 meaning the session is over), and on a login, a logout or a damaged value. With no answer at all the page repeats once with the same key; if that also fails the key stays for the next page load. **Only the recovery key is ever stored by the page: never an access or refresh token** (both stay in HttpOnly cookies). Tabs share the key and are serialised by the existing Web Lock.
   - **Server.** With a key, the new refresh token is not random but `HMAC-SHA256(REFRESH_RECOVERY_SECRET, "worksync:refresh-successor:v1" + hash of the old token + key)`; the database still stores only its hash. If a token that was already used comes back **with a key**, the server derives the token that this exact pair would have produced and looks up its hash: it is accepted only if that token is in the **same family and user, still unused (not revoked) and unexpired**, and then the **same** token is returned (no second live token, no new row; audit `auth.refresh_recovered`). A missing, malformed or wrong key, a successor that was already used, or recovery being switched off (no secret) is **theft exactly as before**: the family is revoked and `auth.refresh_token_reuse_detected` is written.
   - **Concurrency: one advisory lock per token family.** Every transaction that changes a family's tokens first runs `pg_advisory_xact_lock(hashtextextended('refresh-family:' + familyId, 0))` (a 64-bit key, released automatically at commit or rollback): rotation, recovery, reuse revocation, logout (`revokeFamily`) and logout-everywhere (`revokeAllForUser`) all use it, so requests on one family are strictly ordered. After getting the lock the token row is **read again**, so the decision is made on committed state. The outcome of a rotation is returned from the transaction, not thrown, so a reuse revocation is committed instead of rolled back; the audit event and the 401 follow the commit. For two requests with the same old token the second one therefore always sees it as used: with the same key it gets the same unused successor, with a different or missing key the whole family is revoked, whichever request arrived first.
     - **Lock order and deadlocks.** A transaction holds at most one family lock, except `revokeAllForUser`, which takes the locks of all of the user's families that still have an unrevoked token in **ascending key order** (the one fixed order) before touching any row; the lock is always taken before any row lock, and no code waits for a lock while holding row locks or a different family's lock out of order. Two such transactions therefore cannot wait on each other, and a single-family transaction can only wait for one holder that is never itself waiting for it. A new login creates a new random family and needs no lock. A family whose tokens are all revoked cannot gain a usable token again, so it needs none.
     - **What the two earlier timing paths did, and what they do now.** Before the lock, a second request with the same old token took one of two paths depending on timing. _Path A_ (it read the old token after the first request had committed): it saw the token as used and recovered (same key) or revoked the family (otherwise). _Path B_ (it read before the first request committed, then lost the conditional update): it was refused with a 401 **without revoking anything**, and the 401 made the browser clear its cookies. Measured on a scratch API before the change, a different-key duplicate sent at the same instant left the winner's session alive in 40 of 40 trials, 3 ms later in 9 of 40, 9 ms or more later in 0 of 40: the outcome depended on a few milliseconds. There was also a gap in the revocation itself: a revocation could run while a rotation was between its claim and the insert of the new token, and the new token was then missed (a replay sent at the same instant left a usable new token in 47 of 60 trials; by code inspection this predates the recovery work, the old build was not run). Now there is only Path A: the second request waits for the lock, then sees committed state. A different or missing key is always reuse and a revocation always covers the token a concurrent rotation created, so no usable token is left behind. This is stricter than Path B was; the web client sends one shared key and takes a Web Lock, so its own tabs do not trigger it.
   - **Why it does not weaken theft detection.** A thief holding only the stolen cookie does not know the key (it exists only in the owner's browser, for the length of an unanswered refresh), so the derived token does not match and the family is revoked. Nothing is accepted just because it is recent: there is no time window, only "same old token, same key, successor still unused". If a thief and the owner both hold the same new token, the first to use it makes the other's next refresh a reuse. A database leak alone is not enough either, because deriving a token needs the server secret and the key.
   - **Exposure, stated plainly.** (a) The key sits in `localStorage`, so a script running in the page (XSS) can read it. Such a script can already call the refresh endpoint itself, and the key is useless without the HttpOnly refresh cookie; but anyone who obtains **both** the old refresh token and the key can fetch the same new token, which is no more than they could do with the current cookie. (b) A person whose answer is lost and who never returns keeps an unused key; it cannot do anything once the new token has been used or has expired.
   - **Secret handling and rotation.** `REFRESH_RECOVERY_SECRET` (32+ characters) is **required in production** and optional elsewhere (unset means recovery is off and behaviour is the old strict one). All API instances must share it. **Changing it signs nobody out:** issued tokens are verified by their stored hash, never by the secret. The only effect is that a refresh whose answer was lost _before_ the change can no longer be recovered, so that one person signs in again. A leaked secret alone allows nothing (it needs the old token and the key); replace it like any secret.
   - **Known limits.** (1) Two requests with the same old token but _different_ keys (only possible if two tabs lack the Web Lock, that is, on a non-secure page) are not both recoverable: the second is treated as reuse and the family is revoked, in every timing. (2) After a failed repeat, an open page shows the login screen until the next load, when the saved key recovers the session. (3) The recovered cookie's lifetime restarts while the database expiry keeps the original rotation time (a difference of seconds). (4) Rotation grace windows were considered and rejected; recovery is limited by "unused successor", not by time. (5) The lock covers a family, not a login: a login that starts at the same moment as a logout-everywhere creates a new family that the revocation does not include. (6) A stale refresh after a logout is recorded as a reuse attempt in the audit log. (7) Different families can share a lock key by hash collision (about 2^-64); that only makes two requests wait for each other. (8) Rotation runs in an interactive Prisma transaction with its default 5 second limit; a request stuck behind a very slow holder fails with a server error instead of waiting longer, and no token is changed. (9) The advisory lock needs PostgreSQL (it is not portable to another database).
   - **Tests.** API (`auth.e2e-spec.ts`): lost answer recovered; repeat returns the same token; wrong key revokes the family; missing, empty, short and malformed keys keep strict reuse behaviour; reuse after the successor was used revokes the family; no recovery after logout; a key does not work across sessions; 6 simultaneous repeats (5 rounds) all succeed with one token and nothing is revoked. API concurrency (`refresh-concurrency.e2e-spec.ts`): no sleeps decide the order. The test stops one request right after it took the family lock (a spy on the lock method), starts the second, shows in `pg_locks` that it is waiting for the lock, and only then releases the first. Cases: same key (second gets the identical token, 2 rows, no reuse audit); different key, no key, key-then-none and none-then-key (second is refused, family revoked, no live token, one reuse audit, the winner's new token is dead); replay of an old token with a rotation in both orders; logout with a refresh in both orders; logout-everywhere with a refresh in both orders; and an unsynchronised stress test over three families (rotations, replays, logout, logout-everywhere together; no server error, no deadlock, no live token). Web: key saved before the request, forgotten once answered, kept and reused after a lost answer, one repeat with the same key, no token ever stored. Browser: reload during an unanswered refresh, a dropped answer in a live page, replay without the key still ends the session, two tabs together. Mutation checks (recovery off; successor-used check removed; wrong key accepted; key not saved; and each of the three family-lock calls removed) each fail the matching tests.
10. **Real services are not replaced where the claim depends on them.** Redis, the queue and the worker are real in the chains and browser suites. The S3 double, the GitHub signature helper and the AI fake are named in each test as what they are.

**Slices.** 1 backend integration, tenant isolation, authorization · 2 browser end-to-end (Playwright) · 3 performance, responsive checks, stabilization.

## ADR-034 — AI: a replaceable provider, measured risks, facts in and plain text out (2026-12-06)

**Decision (in plain English).**

1. **A provider interface, Anthropic as the default.** Business code talks only to `AiProvider` (`name`, `model`, `complete({system, user, maxOutputTokens, signal})`). `AnthropicProvider` is the one real implementation (plain `fetch` to the Messages API, no SDK, no new dependency). Another provider is one new class plus one line in `AiModule`; summaries, risks, limits and audit do not change. Tests use a `FakeAiProvider`; no test needs a real key.
2. **Unconfigured is a normal state.** Without `ANTHROPIC_API_KEY` the module provides `null` instead of a provider. `GET /ai/status` says `configured: false`; summaries answer 503 "AI is not configured on this server"; risks still answer with their measured indicators and an explanation of `{available: false, reason: 'not_configured'}`. Nothing else in the application is affected. The key lives only in the server environment: it is never sent to the browser, never logged, never stored in the database.
3. **The model never measures.** Risk indicators (overdue, blocked, nobody owns, stalled, due soon, sprint behind, failed automations) are plain arithmetic on database rows with thresholds in one readable table (`RISK_RULES`). The model may only _explain_ those indicators; an explanation containing a number that is not in the supplied facts is withheld (`reason: 'withheld'`).
4. **Facts in, text out.** The server builds every prompt from records the requester may read, in a fixed shape: fixed rules in the system message, and the facts as one JSON block inside `<data>…</data>` (`<` and `>` escaped, 14,000 characters at most). Titles, descriptions and comments are untrusted data, never instructions. People are counted, not named (no names, e-mails or user ids). Chat, documents and attachments are never read. The answer is cleaned (control characters removed, blank lines limited, 4,000 characters at most) and **only ever rendered as plain text**; it cannot trigger any action and nothing it says is written to a record.
5. **Audit without content.** Every call that reaches the provider (or is rejected for the rate limit) is one row in `ai_requests`: who, which organization, kind, target id, provider, model, status, token counts, a short error code and duration. **No prompt, no answer, no title** is stored; CHECK constraints keep `errorCode` to `^[a-z_]{1,40}$` and a pending row unfinished. Provider error text is never read or stored: failures map to four fixed codes (`timeout`, `provider_unavailable`, `provider_rate_limited`, `bad_response`).
6. **Limits.** Per user 20 requests per 10 minutes and per organization 200 per hour (counted from `ai_requests` inside a transaction under a per-user advisory lock, so parallel clicks cannot slip past); provider calls time out after 30 seconds (an abort signal plus a race, so a provider that ignores the signal still times out); output is capped by tokens and characters. Failed provider calls count; unknown ids (404), invalid input (400) and the unconfigured state do not. All limits are environment settings.
7. **Permissions.** Every AI endpoint needs `content:read` and organization membership, the same as reading the data itself; an id from another organization is "not found" before anything is counted or sent. Facts are read through the same organization-scoped queries the product screens use.
8. **Screens.** Project overview: summary panel and risks panel. Sprint page: summary panel. Task sheet: a small summary section. Everything runs **only when a person clicks**; the panels have loading, unavailable, error (with Try again) and success states, and show the answer as plain text with a note that AI can be wrong.

**Not included:** streaming, saved or shared summaries, chat or document summaries, free-form prompts, provider choice in the UI, cost reporting. All are additions on top of this design.

**Slices.** 1 backend (provider, config, prompts, facts, risks, audit table, endpoints, tests) · 2 panels, UI tests and documentation.

## ADR-033 — Analytics: real queries on the real tables, no copies (2026-12-06)

**Decision (in plain English).**

1. **No analytics tables, no cached numbers.** Every figure is computed from the real tables when asked (grouped queries), so it cannot drift from the records. Indexes that already exist (organization, project, status, due date) serve these queries.
2. **Two kinds of numbers, never mixed.** _Snapshot_ numbers describe tasks as they are now (counts by status and priority, overdue, workload). _Activity_ numbers describe what happened inside the date range (created and completed per UTC day, average days to complete). The date range changes only the activity numbers, and the response says which range was used.
3. **One set of filters** everywhere: `workspaceId`, `projectId`, `from`, `to`. Ids are checked against the organization (another tenant's id is "not found"), a project must belong to the chosen workspace, the range is at most 366 days and defaults to the last 30 (UTC days, both ends included). Archived projects are left out unless one is picked on purpose.
4. **Who may read:** every member of the organization (`content:read`), because analytics only summarizes data every member can already open. Analytics never returns titles, descriptions or comments, only counts, ids of people and their names.
5. **Honest edge cases:** no tasks gives `completionRate: null` (never a fake 0% or 100%); a task with two assignees counts once for each person; cancelled work is never overdue and never counted as open; workload shows the busiest 20 people and says when it was cut.
6. **Charts are plain SVG** (as the sprint burndown already is). No chart library is added.

**Sprints (slice 2).** Sprints are listed when their dates overlap the range (a sprint that ends on the first day or starts on the last day is in). A **completed** sprint is read from its frozen report (what was true when it ended, so a task edited later never rewrites history); a **planned or active** sprint is counted live from its open tasks. Cancelled tasks are not "planned". Velocity is story points completed (a missing estimate counts as 0 points). The summary (`completed`) uses only completed sprints, so a half-finished active sprint never lowers the average. A project filter means that project's workspace and only that project's tasks (sprints with none of them are left out; the scope-change numbers are `null` because they cannot be split by project). Up to 200 sprints are returned, with `truncated`.

**Workflows (slice 2).** Runs are counted by the day they were created (UTC). The workspace filter is the workflow's workspace; the project filter is the project stored in the run's context. Archived workflows and archived projects stay in: they are history. "Finished" means succeeded or failed; skipped, queued and running runs are never in the success or failure rate (no finished runs gives `null`). Duration is the average of finish minus start over finished runs that have both times (`measured` says how many), `null` when none. The busiest 20 workflows are listed (ties by id), with `truncated`; the daily series always contains every day of the range.

**Screen (slice 3).** `/o/<org>/analytics` has four tabs (Overview, Tasks, Sprints, Automations) and one filter bar (date range with 7/30/90-day presets, workspace, project). The filters live in the address, so a link or reload keeps them, and every report receives exactly the same filters; a tab only asks for its own report, the overview asks for all three, and data already loaded is reused when switching tabs. Impossible filters (start after end, more than 366 days, a project outside the chosen workspace) are explained on screen and **no request is sent**; picking another workspace drops a project that does not belong to it. Each report has its own loading, empty, error and Retry state, so one failing report never hides the others. A missing number (`null`) is shown as "—" with the reason (for example "No run has finished in this date range yet"), never as 0. Snapshot cards say the date range does not change them. Charts are plain SVG and text bars (no new dependency, no chart library was installed): every bar row states its numbers in text, the trend has a text summary, hover and arrow-key tooltips and a hidden data table. The screen shows only what the API returns.

**Slices.** 1 task analytics API · 2 sprint and workflow analytics API · 3 the Analytics screen.

## ADR-032 — Notifications: ids-only, re-checked on read, idempotent (2026-12-06)

**Decision (in plain English).**

1. A notification stores **only ids** (`ref`, a strict shape per kind) and who caused it. It never stores a title, message or comment text, so nothing private is copied.
2. **Access is re-checked every time it is read.** Each kind registers a rule that matches the screen it points to. A kind with no rule is treated as "not allowed" (fails closed), and a rule that errors also means "not allowed". Anything the person cannot open is returned as `available: false` with no type, ids or text, and is left out of the unread count.
3. **Idempotent.** `dedupeKey` is unique and the insert ignores duplicates, so a redelivered event notifies a person once. A notification is written in the caller's transaction, so it is saved or lost together with the change.
4. **Tenant-safe.** A person only ever reads their own notifications inside the organization in the URL. A database trigger refuses a notification for someone who is not a member of the organization.
5. **Preferences** are one row per person, organization and kind. No row means on. Turning a kind off stops it being stored. Nobody is notified about their own action.
6. **In-app only.** The project has no e-mail provider, so none is added.
7. **Supported kinds** (only those with data today): task assigned (event exists), workflow run failed (notify the workflow's creator), chat mention (the mention rows exist, but no event is written yet; Slice 4 adds one). **Task-comment and document-comment mentions are not supported:** there is no mention data, and none is invented here. They need a decision on a new data model first.

**Real-time (slice 2).** The hint reuses the Phase 9 relay and the per-user room; there is no second channel system. It is sent only after the commit, holds two ids, goes to one person, is best effort (a failure is logged, never raised), and a duplicate delivery sends nothing. The client must treat it as "re-read over REST", never as data.

**Triggers (slice 3).** A trigger writes an outbox message in the same transaction as the change; a worker handler turns it into a notification. This keeps the existing one-handler-per-type rule for workflow events untouched and gives retries for free. Failure notifications go to the workflow's creator only while they can still manage workflows, and are shown only to people who can.

**Chat mentions (slice 4).** Chat already stores mentions (channel members only). The message transaction adds one outbox message per newly mentioned person; the worker re-checks that the mention still exists before notifying, and reading re-checks it again, so an edit that removes a mention hides the notification. Message text never leaves the chat tables.

**Screens (slice 5).** The client treats REST as the only truth. A live hint, a reconnect, a page load and an organization switch all do the same thing: re-read. The bell shows the server's count (`99+` when capped). Links are built from ids and the destination page checks access again. No polling.

**Slices.** 1 foundation (tables, service, API, tests) · 2 real-time delivery · 3 task-assigned and workflow-failed triggers · 4 chat mentions · 5 web screens.

**Trade-offs.** The unread count looks at the newest 100 unread rows so every count can be access-checked; the screen shows "99+" beyond that.

## ADR-031 — Workflow automation: events, matching, safe actions, history (2026-12-05)

**Decision (in plain English).**

1. **Workflows are saved definitions** (trigger, conditions, ordered actions) that belong to one workspace, optionally narrowed to one project. They are versioned (the number goes up only when the definition really changes), start switched off, and are **archived, never deleted** (one-way, enforced by a database trigger). Only Owner and Admin (`workflow:manage`) change them; every member can read them.
2. **Events go through the Phase 9 outbox.** A service writes the event in the same transaction as the change that caused it, and only for a real change. The events are `task.created`, `task.status_changed`, `task.assigned` and `github.pull_request.merged`. The payload is ids and small facts only (no titles, text, comments, branch names, addresses or tokens). It is checked with one strict shared schema.
3. **One execution per workflow and event.** The engine matches enabled, non-archived workflows by organization, workspace, project and trigger, then creates an execution. The database guarantees `UNIQUE(workflowId, eventId)`, so a redelivered message cannot make a second run.
4. **Chains are bounded.** An event caused by a workflow carries a depth and the list of workflows already in the chain. Depth 3 is the limit and a workflow never runs twice in one chain, so loops stop.
5. **One run is one transaction.** It locks the execution row, runs each step inside a savepoint, writes one log line per attempt, and rolls everything back together if the worker dies. Temporary errors are retried with backoff and resume at the failed step. Permanent errors and exhausted retries keep the run as `FAILED`, where a manager can retry it by hand.
6. **Only five safe actions**: set status, set priority, assign, add label, add comment. Each one calls the same service a person's edit uses, so permissions, history and sprint maths are not duplicated. Changes made by a workflow have no person as the actor (they say "workflow"), and a workflow comment has no author and a unique key so it is never posted twice.
7. **Dry run changes nothing.** It validates, checks scope, trigger and conditions against the task as it is, and describes each action. It writes no row, no event and no log.
8. **The pull-request-merged trigger** is fed by the Phase 9 handler, inside its own transaction, at the single point where the merge is first recorded (`firstMerge`: a closed and merged event, and the link was not already MERGED). It emits one event per task linked to that pull request. Redelivered webhooks, repeated events and late events cannot start a workflow twice. The event holds only the repository id and the pull request number.
9. **Two events for the same pull request are serialized** with a transaction-scoped advisory lock taken before the link state is read, so only one of them can decide "first merge".

**Why.** The platform reuses what Phase 9 proved (outbox, queue, worker, idempotent handlers) instead of adding a second pipeline. Every step either happens once or can safely be repeated, and nothing a person could not do by hand is available to a workflow.

**Not in this phase.** Schedules, webhooks out, e-mail or chat actions, delete actions, branching or loops inside a workflow, editing a past run, notifications about failures (Phase 11), pruning old runs.

**Trade-offs.** A run keeps its saved definition, so editing a workflow never rewrites history, and retry uses the old definition. A failed run is not retried forever; it waits for a person. Tasks linked only through the title or branch name (not the description) are the ones that trigger.

**Found during final verification.** Two different deliveries that merge the same pull request at the same time both believed they were first, and the second failed on the unique event key. Fixed with the advisory lock in point 9, and covered by the existing race test.

## ADR-030 — GitHub integration, outbox and worker (2026-12-03)

**Decision (in plain English).**

1. **One GitHub connection per organization**, made by an Owner or Admin (`integration:manage`) through GitHub's OAuth. The access token is stored **encrypted (AES-256-GCM)**, with a fresh random IV every time and the organization id mixed in as "associated data", so a copied ciphertext cannot be decrypted anywhere else. The browser never receives the token, and errors and logs never contain it.
2. **OAuth "state"** is a random single-use value (only its hash is stored) that ties the round trip to the person, the organization and a 10-minute window. The callback also requires the same logged-in person and re-checks their permission.
3. **A repository is attached to exactly one workspace** and gets **its own webhook secret** (stored encrypted). The webhook address contains the repository's id; the signature is checked against **that repository's secret** only, never against anything inside the payload. This is what stops one tenant's events from being delivered to another tenant.
4. **Webhook intake is "store first, answer fast".** The signature (HMAC-SHA256 over the **raw bytes**, compared in constant time) is checked before anything is parsed. The delivery is saved (`github_events`, unique per repository and delivery id, so a repeat is recognised) together with an **outbox** row in the **same database transaction**, and the endpoint answers `202`. Payloads over 2 MB are refused.
5. **Outbox + BullMQ + worker (reusable by Phase 10).** A domain event is written to `outbox_events` in the same transaction as the change that caused it. A **dispatcher** in the worker process picks pending rows (`FOR UPDATE SKIP LOCKED`, safe with several workers), adds a BullMQ job whose id is the outbox row id (adding twice is harmless), and marks the row dispatched. A **handler registry** maps an event type to a function; Phase 10 registers workflow handlers the same way. Delivery is **at least once**, so every handler must be safe to run twice. Failed jobs retry with exponential backoff; after the last attempt the outbox row is marked `FAILED` with the error, never silently lost.
6. **The worker is a second entry point of the API code** (`apps/api/src/worker.ts`; `apps/worker` starts it). It reuses `TasksService`, so task rules, history, activity and sprint maths are not duplicated.
7. **What a pull request does.** Task keys such as `WS-12` are read from the PR **title and branch name** (not the description, which anyone could use to touch unrelated tasks) and matched only against projects in **the repository's own workspace**. A link row is stored per task and PR (a database rule refuses cross-workspace links). If the project has the opt-in setting **"merged pull requests complete tasks"** (off by default) and the PR was **merged**, each linked task moves to COMPLETED through the normal task service: same history, same activity, same sprint effects. It happens **once**: the link's PR state must change to MERGED for the first time, the task must still be open, and the event itself is processed under a row lock.
8. **System changes have no human actor.** `task_history.actorId` becomes nullable (a safe relaxation; no data changes). The screen shows such changes as made by "System", and activity entries say `source: github`.

**Why.** Webhooks are unauthenticated internet traffic, so everything is verified first, stored, and processed later by something that can retry. The outbox gives "no lost and no double events" without a distributed transaction. Per-repository secrets and workspace-checked links keep tenants apart even if one part has a bug.

**Not in this phase.** Push and commit events are stored and ignored; branch-only links; GitHub Enterprise Server; per-user GitHub identity mapping (so PR authors are not matched to WorkSync users); pruning old `github_events`/outbox rows (a scheduled clean-up job is future work); several GitHub accounts per organization.

**Trade-offs.** Payloads are kept in `github_events` for debugging, which grows over time. The token is long-lived (an OAuth app token); revoking it on GitHub's side makes the next call fail and the screen asks to reconnect. Webhook delivery to a development machine needs a public tunnel (documented in `SETUP_GUIDE.md`).

**As built (details that were decided while implementing).**

- _Webhook intake:_ `POST /api/v1/webhooks/github/:repositoryId` is public and exempt from the CSRF header rule (a new `@SkipCsrf()` marker; GitHub's servers cannot send our browser header and have no cookie to abuse). It must also be `@Public()`. Before the normal JSON parser runs, a raw-body reader keeps the exact bytes (2 MB limit, answered with a plain 413 and no internals). The order inside is fixed: find the repository (unknown, malformed and switched-off ids all answer 404) → verify the signature on the raw bytes → only then read headers and JSON → check the payload names this repository → store. Throttled to 300 requests a minute per address, with room for GitHub's retries.
- _What is stored:_ only the pull request fields we use (title, branch, state, merged, number, link), never the description, user names or e-mail addresses. Events that are not handled (other actions, other event types, malformed) are stored as `IGNORED` with an empty payload. `ping` is answered and not stored.
- _Outbox and queue:_ `OutboxService.add(tx, …)` writes the message in the caller's transaction. `OutboxDispatcher.dispatchBatch()` claims rows with `FOR UPDATE SKIP LOCKED`, calls `addBulk` with `jobId = outbox id`, then marks them `DISPATCHED` in the same transaction; if Redis is down the whole step rolls back and the rows stay `PENDING`. Finished jobs are kept 7 days so a repeated hand-over is still recognised. `OutboxWorker` runs the registered handler, records every attempt, retries with exponential backoff (5 attempts, 2 s first wait), and marks the row `FAILED` with a shortened reason after the last attempt. A message with no handler fails at once, without retries. Redis is opened lazily, so the API and its tests work without it.
- _Merge handling:_ one transaction per event: lock the event row → only a `RECEIVED` event is processed → create or update the links → on the first "closed + merged" event for a link, if the project opted in, call `TasksService.completeAsSystem` (locks the task row, skips tasks that are already completed, cancelled or in an archived project, then records history, activity and position exactly like a person's change, with no actor and `source: github`). A link already `MERGED` never goes back, so a late or repeated event cannot trigger a second change. If anything throws, the whole transaction (links included) rolls back and the job is retried.
- _Live updates from the worker:_ browsers are connected to the API process, not the worker. After a commit the worker sends an ids-only "something changed" note through a Redis channel (`OrgChangeRelay`); the API forwards it to the organization's room. Without Redis the change shows up on the next refresh.
- _Known limit:_ the order of two events for the same pull request is not guaranteed when two workers run at once. A merged pull request always stays merged, but an older "closed without merge" arriving late could briefly show a pull request as closed; GitHub's next event corrects it.

## ADR-029 — Sprints: workspace-level plans over real tasks, history that cannot be rewritten (2026-12-03)

**Decision:** A **sprint** is a time-boxed plan that belongs to a **workspace** and can hold tasks from **any project in that workspace**. There is no "team" table in WorkSync; the workspace is the team's container, and the project member lists only say who works on a project.

**A sprint links to tasks, it never copies them.** Every number (done, remaining, overdue, progress) is calculated from the real tasks, so when someone moves a card on any board the sprint is already right. Nothing has to be kept in sync. Adding a task to a sprint **does not change the task's status** (a task marked Backlog stays Backlog; the sprint board shows it in its own column). Only top-level tasks are added; subtasks follow their parent.

**Lifecycle:** `PLANNED → ACTIVE → COMPLETED`, nothing else. Only **one sprint per workspace can be active**. Only planned sprints can be deleted; completed ones are history. Completing a sprint says explicitly what happens to unfinished tasks: carried to a planned sprint of the same workspace, or returned to the backlog ("backlog" here means tasks that are in no open sprint; it is not the same word as the task status Backlog).

**Rules the database itself enforces** (so a bug or two people clicking at once cannot break them): one active sprint per workspace; a task in at most one open sprint (a task can sit in many _completed_ sprints, which is how carry-over history stays); the task and the sprint belong to the same organization (composite foreign keys) and the same workspace; subtasks are refused; end date not before start date; status always matches its timestamps and report; an open sprint entry has no outcome and a finished one always has one; history entries are never edited.

**Frozen reports.** When a sprint is completed, one report (what was planned, finished, carried over, per person, the burndown, and the list of tasks with their key, title, size and outcome) is written into the sprint and **the database then refuses any change to that sprint or its finished entries**. Later edits, reopened tasks or deleted tasks cannot rewrite a past sprint. The history log (`sprint_events`) keeps the task id without a foreign key on purpose, so it survives the task being deleted.

**Who can do what:** only people with `sprint:manage` (Project Manager, Admin, Owner) create, edit, start, complete or delete sprints and plan which tasks go in. Everyone with read access can see sprints and their numbers. Moving a task on the sprint board uses the normal task rules (anyone who can edit tasks). Viewers can only read. Another organization's sprint is "not found".

**Sprint board.** The board reuses the task statuses. Task order inside a column is stored per project, and a sprint can mix projects, so the sprint board changes **status only** and sorts cards by priority and number; it does not offer free ordering inside a column.

**Dates** are calendar dates (like task due dates) and "today" is the server's UTC date, the same as everywhere else in the app.

**Live updates** need nothing new: every change under the organization already sends the "something changed" hint (ADR-025), and sprint data is re-read through the permission-checked API.

**Deferred:** sprint capacity and workload per person (designed in `DATABASE_DESIGN.md`, not built; to be scheduled later). `Task.estimate` (story points, 0 to 100) is built now because progress and burndown use it when tasks are estimated.

## ADR-028 — Document sharing and comments: one access rule, "restricted" documents (2026-12-03)

**Decision:** A document is either **open** (today's behaviour: every organization member reads it, everyone except Viewers edits and comments) or **restricted**. A restricted document can be seen only by its **author**, by **organization Owners and Admins**, and by **people it was shared with**. Each shared person gets one level: **View**, **Comment** or **Edit**. Comments are a flat thread on the whole document (no text anchors yet), plain text, up to 2000 characters, with edit, delete and "resolved".

**One rule, written once.** `documentLevel()` in `packages/shared/src/document-access.ts` is a pure function that turns facts (role, is-author, restricted, share, archived project) into a level: none, view, comment or edit. The API and the collaboration server both call it with facts read from the database, so they cannot disagree. A level of "none" is always answered as **"not found"** (404 in the API, a refused connection live), so nobody can learn that a restricted document exists.

**Ceilings that sharing can never break:**

- A share never gives more than the person's organization role allows: **Viewers stay read only** whatever they are given (the API also refuses to grant a Viewer more than View).
- A document in an **archived project** is read only for everybody, shares included.
- Only the **author and organization Owners/Admins** can share, un-share or switch "restricted" on or off. Someone given Edit cannot pass access on, so sharing cannot be used to climb to more rights. Project managers are not let in automatically.
- A share is only meaningful while the document is restricted. On an open document it is stored but has no effect (everyone already has access); the Share dialog says so.
- People who are not active members of the organization cannot be given a share.

**Where it is enforced:** the document list (restricted documents are left out of the page **and the total**), opening, renaming, deleting, versions, version content, comments, and the live editing connection. Removing a member (or a member leaving) deletes their shares, so a later re-invitation does not silently bring back old access.

**Revocation.** Un-sharing, restricting a document or lowering someone's level takes effect for REST calls on the very next request. Live editing connections are re-checked by the collaboration server, which now does so every **10 seconds** (was 30) and closes any connection that lost access or whose level changed; the person's browser then asks the API and shows "no access". Limit: content already received by the browser before the check cannot be taken back.

**Trade-offs:** a document is restricted for everyone at once (no per-folder or per-role sharing yet); no sharing with groups; no link sharing; comments are not anchored to text and have no replies; there is no notification when someone is mentioned or shared with (Phase 11).

## ADR-027 — Team communication: channel privacy, direct messages, live delivery (2026-12-03)

**Decision:** Chat has three kinds of conversation: **public channel**, **private channel**, and **direct message** (exactly two people). Group conversations of more than two people are not built (a private channel does that job).

**Who can see and do what** (checked in the database on every request, never taken from the browser):

| Kind    | Who can read                                | Who can post                           | Who manages it                                                                  |
| ------- | ------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------- |
| Public  | every organization member (without joining) | members of the channel, except Viewers | channel owner; org Owner/Admin may rename or delete                             |
| Private | only its members                            | members, except Viewers                | channel owner adds, removes, renames and deletes; nobody else (not even admins) |
| Direct  | only the two people                         | the two people, except Viewers         | nobody: cannot be renamed, left, deleted, or have people added                  |

- **Privacy is not overridden by seniority.** Org Owners and Admins do NOT see private channels or direct messages they are not part of, and cannot add themselves to one. They cannot rename, delete or moderate a private channel either: only its owner can. (An earlier draft let admins delete private channels; that was dropped because it would let someone destroy content they are not allowed to read.) When a private channel's last owner leaves, ownership passes to the longest-standing member, and a private channel with no members left is deleted (a public channel stays, so its history is not lost).
- **A channel you may not see does not exist for you.** Lists, details, history, members, joining, typing and live rooms all answer exactly like a missing id (404 / "not found"). Counts and unread numbers only include channels the caller can see. Channel ids from another organization are 404 as well, because every lookup includes the organization from the verified membership.
- **Viewers** can read what they can see but cannot create channels, post, edit, or start direct messages (role matrix: messages need `content:write`).
- **Immediate revocation.** Because the check happens on every request, removing someone from a private channel, from the organization, or deactivating their account stops their access at once. For live connections the server also takes the person out of the channel's live room right away (and removes their channel rows when they leave or are removed from the organization, so a later re-invitation does not restore old private access). A direct message with a person who left the organization becomes unreachable for them; the other person keeps their history.
- **One direct message per pair** is enforced by a unique key on the sorted pair of user ids in the database, so two simultaneous "start a chat" requests give the same conversation.
- **Messages are plain text** (max 4000 characters). The browser shows text, never HTML, so a message cannot run code. Deleting a message erases its text immediately (the row stays so threads keep their shape). Editing and deleting need authorship (or channel ownership, or org Owner/Admin in public channels). Mentions are saved only for people who are members of that channel, so a mention can never reveal or notify an outsider; notifications themselves are Phase 11.
- **Threads** have one level: a reply must point to a top-level message of the same channel. The database enforces "same channel" with a composite foreign key, not just the service.
- **History** is read newest first with cursor pagination (the cursor message must belong to the same channel), 50 per page, at most 100.

- **Direct messages resume.** If someone starts a direct message with a person they already talked to, they get the same conversation back (history intact). If one of them left the organization and came back, the conversation resumes when either of them opens it again; both are put back in it and nobody else is involved.

**Live delivery.** Unlike ADR-025 ("hints, not data"), chat messages are sent through the connection as data, because chat is read in the moment and refetching on every message would be wasteful. This is safe because the data goes only to the room `channel:{id}`, and a connection can join that room only after the same database access check as the REST API ("not found" otherwise). The generic "something changed" hint is switched off for chat routes so each message does not refresh boards and task lists. Typing indicators are sent only by connections that are in the room, limited to one per 2 seconds, and shown for 5 seconds. "Online" status is derived from live connections that joined the organization and is sent only to that organization's room. When access ends (left, removed, channel deleted, organization removal or deletion, deactivation) the server removes the connection from the room and sends `chat:evicted` with the channel id; when access to the whole organization ends, `channelId` is `null`, meaning "everything chat-related in this organization". Deleting a channel is audited.

**Trade-offs / known limits:** one API server only (rooms and online status in memory; the Redis adapter is a later step, as in ADR-025); no message search yet; mentions give no notification until Phase 11; "unread" counts all non-deleted messages after the last read time, including thread replies; org admins cannot read private channels even in an emergency (they would need to be invited) — a deliberate privacy-first choice that can be revisited with an audited "break glass" feature.

## ADR-026 — Shared documents: separate Hocuspocus server, Yjs content, client-side restore (2026-12-03)

**Decision:** Documents are edited through a separate **collaboration server** (`apps/collaboration`, Hocuspocus 4, port 4001), not inside the API, as the architecture planned. The browser reaches it at `/collab` on the same address as the website (the dev server and a production reverse proxy forward it), so the same HttpOnly login cookie is sent. The editor is Tiptap; its content is a Yjs document (CRDT), so simultaneous edits merge without conflicts and changes made while briefly offline merge on reconnect. The current content is stored as bytes in `documents.yjsState`; `document_versions` keeps snapshots.

**Why separate:** long-lived editing connections and CPU-heavy merging should not share a process with the REST API, and it can be scaled or restarted on its own. **Trade-off:** a second process to run; settings and the JWT secret are shared through `.env`; the database is shared (documents are saved by the collaboration server, document records by the API).

**Security rules:** the cookie is verified (HS256 only) and the user must be an active member of the document's organization with read rights; the answer to "no such document" and "not yours" is identical; the document name must be a UUID; Viewers and documents in an archived project get a read-only connection (the server ignores their changes); connections with a foreign Origin are refused; cursor names and ids are written by the server from the database, so they cannot be spoofed; access is re-checked every 30 seconds (removed member, deactivated account, deleted document, changed rights all close the connection, and the browser then asks the REST API what happened and reconnects or shows "no access"); messages over 2 MB are refused; saved content over 5 MB is refused (last good copy kept, people disconnected); named versions are rate limited.

**Versions:** an automatic version is saved with an edit at most every 10 minutes (never for an empty document); people can save named versions; at most 50 per document, automatic ones are removed first. **Restore** is done in the editor as an ordinary edit (clear, then insert the old content), after saving the current content as "Before restore". Because it is an ordinary edit, everyone sees it live, it needs write access like any edit, and no special server channel is needed.

**Permissions:** the organization role decides by default (everyone reads; everyone except Viewers edits; author or project manager deletes). Per-document sharing, "restricted" documents and document comments were added later: see **ADR-028**, which also changes the access re-check below from every 30 seconds to every 10.

**Known limits / later:** one collaboration server (more would need Hocuspocus' Redis extension so everyone editing a document reaches the same server); soft-deleted documents have no recovery screen yet; no per-connection edit throttling (only message size limits); the editor does not keep unsynced changes across a page reload.

## ADR-025 — Real-time: "something changed" hints over Socket.IO (2026-12-03)

**Decision:** The API runs a Socket.IO server (same process and port as the REST API, path `/api/v1/socket.io`). It carries **hints, not data**: after any successful change under `/organizations/:orgId/...` an interceptor sends `org:changed` with only ids (organization, project, task, who) to the people watching that organization. Browsers then re-read the data through the normal REST API, which checks permissions on every request.

**Why:** (1) A real-time event can never leak anything the user may not read, because it contains nothing. (2) One interceptor covers every present and future endpoint, so a new feature cannot forget to announce. (3) Optimistic-update and permission logic stay in one place (REST). **Trade-off:** each announcement refreshes the open screens of the organization instead of patching one card; bursts are merged (250 ms) to limit load. Finer-grained updates can use the project/task ids already in the event later.

**Security rules:** the connection signs in with the same HttpOnly login cookie when it is made (no valid session or deactivated account = refused); connections from another website (Origin header) are refused, which stops cross-site hijacking; joining an organization or project room requires a database membership check, and "no access" and "does not exist" give the same answer; incoming messages are validated (Zod), limited to 10 KB, and a connection sending more than 60 messages in 10 seconds is dropped; a removed or departed member, or everyone in a deleted organization, is taken out of the rooms immediately; changing a password or deactivating an account closes that user's live connections; the browser renews an expired session and reconnects.

**Presence:** who is viewing which project and task is held in memory per API server (one person with several tabs counts once). The task shown must belong to the project being watched.

**Editing safety:** text a person is typing is never replaced by another person's live edit; they get a warning, and Cancel shows the other version. Saving is still "last write wins" (documents with real merging come with Yjs).

**Known limits / later:** **one API replica only.** Rooms and presence live in the memory of the API process, so a second replica would split people into rooms that cannot see each other's announcements. Supporting several replicas needs the Socket.IO Redis adapter (Redis is already running); it is **not built**, and the production Compose file runs a single `api` container (Phase 15 decision, ADR-036; same reasoning as the in-memory rate limiter, ADR-015). Do not scale `api` above 1. Invitations accepted by a new member are not announced to the existing members (that route is outside an organization URL). Yjs/Tiptap documents will use the separate collaboration server.

## ADR-024 — Task attachments: validation, safe delivery and cleanup (2026-12-03)

**Decision:** Files are stored in S3-compatible storage (ADR-012/013); the database keeps metadata only. Rules, all enforced on the server (the web app only gives early, friendly warnings):

1. **Never trust the browser.** The type is detected from the file's first bytes (PNG, JPEG, GIF, WebP, PDF, ZIP/Office, or valid UTF-8 text). The extension must match the detected kind; `.exe`, `.svg`, `.html`, scripts and unknown types are refused (415). Text files are always stored and served as `text/plain`, so a renamed HTML file can never run as a web page.
2. **Limits:** 10 MB per file, 25 files per task, empty files refused, uploads throttled (30/minute), one file per request.
3. **Safe names and keys:** the stored key is generated (`org/{orgId}/task/{taskId}/{uuid}`), never built from the user's file name, so path tricks are impossible. Display names have folders, control characters and invisible direction-override characters removed.
4. **Safe downloads:** only through the API (never a public bucket link), after the membership check, with the organization and task in the lookup (another tenant's id is "not found"). Headers: `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, `Cache-Control: private, no-store`.
5. **Permissions:** upload needs `content:write`; delete needs the uploader or `project:manage`; archived projects refuse upload and delete but still allow download.
6. **Cleanup:** deleting a task, project or organization removes the database rows first (cascade), then deletes the stored files on a best-effort basis. A storage failure never blocks the delete; at worst an orphaned object remains (a periodic cleanup job can be added later). An upload whose database write fails removes its stored object.
7. **Tests** use a separate bucket (`worksync-test-files`) that is emptied before each run.

**Known limitations:** no malware or virus scanning (planned for the production hardening phase); no per-organization storage quota yet; files pass through the API (10 MB, in memory) instead of direct-to-storage uploads, which is fine at this size.

## ADR-013 — Object storage: Chainguard's MinIO image (2026-12-02) — Status: RESOLVED

**Problem:** `minio/minio` is no longer on Docker Hub (community images stopped Oct 2025; the upstream project is in maintenance/source-only mode). Compose could not pull it, and we do not want an unvetted third-party rebuild of a storage server (supply-chain risk).
**Decision:** Use `cgr.dev/chainguard/minio`, Chainguard's maintained build of MinIO from source. It was chosen over Garage and deferring attachments because it is the closest drop-in (same S3 API, same configuration) and comes from a security-focused publisher.
**Verified (2026-12-02):** pulls without authentication; MinIO `RELEASE.2026-11-23T00-10-37Z`; runs as a non-root user (65532); can write its data volume; container health check passes and was shown to fail on a closed port and on a non-200 answer; an S3 round trip (create bucket, upload, download and compare, list, delete) succeeds with the AWS SDK; wrong credentials are rejected.
**Pinned by digest** (`sha256:8cde9032…acae0e`) in `docker-compose.yml` for reproducibility. Chainguard's free tier publishes only `latest`, so security updates are picked up by deliberately re-pinning (procedure in `SETUP_GUIDE.md` 2b).
**Trade-offs:** (1) AGPLv3 license — fine for running it as a separate service; revisit if WorkSync is distributed commercially. (2) The free image has no `mc` client or curl, so health checking uses bash; bucket setup will be done from the application through the S3 API. (3) Digest pinning means no automatic updates.
**Phase 15 note:** `docker-compose.prod.yml` pins the Docker Hub build of the same image instead, because `cgr.dev` was unreachable from the build environment (ADR-036 point 12); the development pin above is unchanged.
**Exit plan:** the application uses only the generic S3 API, so the provider can be swapped (for example to Garage or a cloud S3) without application code changes.

## ADR-012 — File storage (2026-12-01)

**Decision:** S3-compatible API everywhere. MinIO (Chainguard build, ADR-013) in Docker for local development. Uploads validated by size and MIME type, served through signed URLs.
