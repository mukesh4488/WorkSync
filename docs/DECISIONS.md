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
- **Access JWT** (15 min) + **refresh token** (7–30 days, random, **stored hashed**, rotated on every use, reuse detection).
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

## ADR-015 — Rate limiting storage (2026-12-02) — Status: OPEN

**Decision (temporary):** `@nestjs/throttler` with its default in-memory store. Limits: 100 requests/min/IP globally; 10/min on login and register; 5/min on account deactivation.
**Why:** Correct for a single API process and avoids an extra dependency now.
**Must change:** Move to a Redis-backed store before running more than one API instance (Phase 15), otherwise each instance counts separately.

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

## ADR-026 — Shared documents: separate Hocuspocus server, Yjs content, client-side restore (2026-12-03)

**Decision:** Documents are edited through a separate **collaboration server** (`apps/collaboration`, Hocuspocus 4, port 4001), not inside the API, as the architecture planned. The browser reaches it at `/collab` on the same address as the website (the dev server and a production reverse proxy forward it), so the same HttpOnly login cookie is sent. The editor is Tiptap; its content is a Yjs document (CRDT), so simultaneous edits merge without conflicts and changes made while briefly offline merge on reconnect. The current content is stored as bytes in `documents.yjsState`; `document_versions` keeps snapshots.

**Why separate:** long-lived editing connections and CPU-heavy merging should not share a process with the REST API, and it can be scaled or restarted on its own. **Trade-off:** a second process to run; settings and the JWT secret are shared through `.env`; the database is shared (documents are saved by the collaboration server, document records by the API).

**Security rules:** the cookie is verified (HS256 only) and the user must be an active member of the document's organization with read rights; the answer to "no such document" and "not yours" is identical; the document name must be a UUID; Viewers and documents in an archived project get a read-only connection (the server ignores their changes); connections with a foreign Origin are refused; cursor names and ids are written by the server from the database, so they cannot be spoofed; access is re-checked every 30 seconds (removed member, deactivated account, deleted document, changed rights all close the connection, and the browser then asks the REST API what happened and reconnects or shows "no access"); messages over 2 MB are refused; saved content over 5 MB is refused (last good copy kept, people disconnected); named versions are rate limited.

**Versions:** an automatic version is saved with an edit at most every 10 minutes (never for an empty document); people can save named versions; at most 50 per document, automatic ones are removed first. **Restore** is done in the editor as an ordinary edit (clear, then insert the old content), after saving the current content as "Before restore". Because it is an ordinary edit, everyone sees it live, it needs write access like any edit, and no special server channel is needed.

**Permissions today:** the organization role decides (everyone reads; everyone except Viewers edits; author or project manager deletes). Per-document sharing (`DocumentPermission`) and document comments are designed in `DATABASE_DESIGN.md` but not built.

**Known limits / later:** one collaboration server (more would need Hocuspocus' Redis extension so everyone editing a document reaches the same server); soft-deleted documents have no recovery screen yet; no per-connection edit throttling (only message size limits); the editor does not keep unsynced changes across a page reload.

## ADR-025 — Real-time: "something changed" hints over Socket.IO (2026-12-03)

**Decision:** The API runs a Socket.IO server (same process and port as the REST API, path `/api/v1/socket.io`). It carries **hints, not data**: after any successful change under `/organizations/:orgId/...` an interceptor sends `org:changed` with only ids (organization, project, task, who) to the people watching that organization. Browsers then re-read the data through the normal REST API, which checks permissions on every request.

**Why:** (1) A real-time event can never leak anything the user may not read, because it contains nothing. (2) One interceptor covers every present and future endpoint, so a new feature cannot forget to announce. (3) Optimistic-update and permission logic stay in one place (REST). **Trade-off:** each announcement refreshes the open screens of the organization instead of patching one card; bursts are merged (250 ms) to limit load. Finer-grained updates can use the project/task ids already in the event later.

**Security rules:** the connection signs in with the same HttpOnly login cookie when it is made (no valid session or deactivated account = refused); connections from another website (Origin header) are refused, which stops cross-site hijacking; joining an organization or project room requires a database membership check, and "no access" and "does not exist" give the same answer; incoming messages are validated (Zod), limited to 10 KB, and a connection sending more than 60 messages in 10 seconds is dropped; a removed or departed member, or everyone in a deleted organization, is taken out of the rooms immediately; changing a password or deactivating an account closes that user's live connections; the browser renews an expired session and reconnects.

**Presence:** who is viewing which project and task is held in memory per API server (one person with several tabs counts once). The task shown must belong to the project being watched.

**Editing safety:** text a person is typing is never replaced by another person's live edit; they get a warning, and Cancel shows the other version. Saving is still "last write wins" (documents with real merging come with Yjs).

**Known limits / later:** with more than one API server, rooms and presence need the Socket.IO Redis adapter (Redis is already running); same reasoning as the in-memory rate limiter (ADR-015). Invitations accepted by a new member are not announced to the existing members (that route is outside an organization URL). Yjs/Tiptap documents will use the separate collaboration server.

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
**Exit plan:** the application uses only the generic S3 API, so the provider can be swapped (for example to Garage or a cloud S3) without application code changes.

## ADR-012 — File storage (2026-12-01)

**Decision:** S3-compatible API everywhere. MinIO (Chainguard build, ADR-013) in Docker for local development. Uploads validated by size and MIME type, served through signed URLs.
