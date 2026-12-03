# WorkSync — Implementation Status

_Last updated: 2026-12-03_

Rule: a feature moves to **Completed** only after it has been tested.

## Current phase

**Phase 6 (first slice) — live updates and presence: implemented and tested. Awaiting owner review.** Phase 5 (projects, tasks, attachments) is complete and committed. The rest of Phase 6 (shared documents with Yjs/Tiptap) is not started; see below.

## Completed features (tested)

**Phase 0–1** — architecture docs, Git, monorepo, tooling, Docker (PostgreSQL, Redis, MinIO via Chainguard image).

**Phase 2 — backend foundation** — Prisma, NestJS API, authentication (rotating refresh tokens with theft detection, Argon2id, HttpOnly cookies, CSRF, rate limiting), account management, audit log, tenant isolation guard.

**Phase 3 — frontend foundation** — React app shell, auth screens, route guards, tab-safe session refresh, profile settings.

**Phase 4 — organizations and workspaces** — organizations, members and role hierarchy, secret-link invitations, workspaces, switchers, deletion safeguards.

**Phase 5 — projects and tasks**

_Database:_ migration `add_projects_tasks` (additive): `projects`, `project_members`, `labels`, `tasks`, `task_assignees`, `task_labels`, `task_dependencies`, `task_comments`, `task_history`, `activities`.

_Backend (`/api/v1/organizations/:orgId/…`):_

- **Projects:** create (Project Manager and above; generated or explicit key like `PT`), edit, archive/unarchive, delete (archived first, name retyped, audited), team roster, labels, activity feed, per-project statistics (counts by status and priority, overdue, progress).
- **Tasks:** create, edit, move (Kanban), delete (creator or project manager), numbered per project (`PT-12`; atomic counter, safe under concurrent creation), status/priority/due date/description, subtasks (one level), assignees (organization members only), labels (this project's only), dependencies (same project; circular links refused), comments (author edits; author or project manager deletes), per-field history.
- **Search and filtering:** text search over title, description and keys; filters by status, priority, assignee (`me`, `unassigned`, a person), label, due range, overdue; sorting; pagination. Wildcard characters typed by users are escaped.
- **Kanban ordering:** server-authoritative positions with automatic renumbering when gaps run out.
- **Archived projects are read-only** for every change.
- **Organization dashboard numbers:** projects, open tasks, overdue tasks, "my" open tasks.

_Frontend:_ projects list; project views Overview, Board (mouse and keyboard drag and drop, optimistic updates with rollback), List, Calendar, Activity, Settings; task panel (deep-linkable via `?task=<id>`); My Tasks; real global search; filters stored in the address bar; read-only presentation for Viewers and archived projects.

**Phase 5 — file attachments** (ADR-024)

_Database:_ migration `add_attachments` (additive): `attachments` table.

_Backend:_ upload, download and delete on tasks. 10 MB and 25-per-task limits; file type detected from the bytes with extension matching; SVG/HTML/executables refused; sanitized names and generated storage keys; downloads only through the API with `attachment`, `nosniff`, sandbox CSP and no-store headers; uploader-or-manager delete; archived projects read-only except download; stored files removed when a task, project or organization is deleted; activity feed entries; the API starts without storage configured (uploads answer 503).

_Frontend:_ Attachments section in the task panel (file picker and drag and drop, early size/type warnings, download under the real name, delete with confirmation), paperclip count on cards.

**Phase 6 — live updates and presence** (ADR-025)

_Backend:_ Socket.IO connection at `/api/v1/socket.io`, signed in with the same login cookie (refused without a valid session, for deactivated accounts, and from other websites' pages). Rooms for organizations and projects, joined only after a database membership check. Every successful change under `/organizations/:orgId/...` announces "something changed" (ids only, no data) to the people watching that organization. Presence: who is looking at which project and which task. Access removal is immediate (removed or leaving members, deleted organizations, password change/deactivation close live connections). Message validation and a flood guard.

_Frontend:_ the board, list, calendar, task panel, activity and dashboard update by themselves when someone else changes something (bursts are merged into one refresh; missed changes are caught up after a reconnect). "Live / Reconnecting" indicator, avatars of the other people in the project, "X is also viewing this task" in the task panel, and text you are typing is never overwritten by someone else's edit (you get a warning instead).

## In progress

Nothing.

## Deferred / not done in Phase 5

- **Shared documents (Yjs/Tiptap, live cursors, offline merge)** — the remaining part of Phase 6. Needs the separate collaboration server (`apps/collaboration`); not started.
- **Mentions and notifications** for comments/assignments — Phases 7 and 11.

## Known bugs / limitations

- Live updates: one API server only (rooms and presence live in memory; several servers need the Redis adapter, ADR-025); a person added to an organization through an invitation sees the change on their next page load, not live; each change refreshes the whole organization's open screens (simple and safe, not the most economical).
- Attachments: no malware scanning, no storage quota per organization, no image thumbnails/preview (files download only); an interrupted delete can leave an orphaned stored file (harmless, unreachable).
- Invitation links must be shared by hand; emails are not verified (Phase 11).
- Rate limiter is in-memory — move to Redis before multiple API instances (ADR-015).
- The board loads up to 200 tasks per project view; beyond that it says so and asks to filter.
- Overdue and "today" use the server's UTC date, not each user's time zone.
- Search is simple "contains" matching (no ranking or full-text index).
- Subtasks count as tasks in project statistics.
- No dark mode; single JavaScript bundle (~890 kB, ~270 kB gzipped); logged-out page loads log two expected 401s.
- Automatic token refresh verified by unit tests only (Playwright test planned in Phase 14).
- npm audit: 3 "high" findings in `effect`, reachable only via the Prisma CLI config loader (dev tooling).
- No Swagger/OpenAPI docs yet (Phase 16).

## Tests (run 2026-12-03)

| Suite                              | Command            | Result                      |
| ---------------------------------- | ------------------ | --------------------------- |
| API unit (12 suites)               | `npm test`         | **76 passed**               |
| Web unit/component (13 files)      | `npm test`         | **71 passed**               |
| API end-to-end (8 suites, test DB) | `npm run test:e2e` | **234 passed**              |
| Lint, format, type-check, build    | `npm run lint` etc | pass (all three workspaces) |

**Phase 5 end-to-end coverage (86 tests):** project permissions, key rules, statistics from real tasks, archive/delete safeguards, **14 outsider probes per area** (projects and tasks), cross-organization access through your own URL, concurrent task numbering, Kanban moves including **45 insertions forcing renumbering**, dependency cycle detection (direct and indirect), filters/search/sort/pagination, comments permissions, archived read-only behavior.

**Live-updates coverage:** 22 end-to-end tests with real Socket.IO connections (no cookie / forged cookie / other website / deactivated account refused; non-members and wrong-organization projects get the same "not found" as a missing id; announcements reach watchers but never outsiders or people who did not join; announcements carry ids only; reads and refused or failed changes announce nothing; presence shows each person once, follows project and task, and drops on disconnect; removed members stop receiving at once; password change closes connections; flooding is cut off). Checked by deliberately breaking the membership check and the removal step (tests failed as they should). 12 API unit tests (presence, cookie reading) and 19 web tests (connection handling, merged refreshes, reconnect catch-up, session renewal, presence, draft protection).

**Manual browser check (2026-12-03), all worked:** with one person signed in in the browser and a second person acting from a script: the "Live" indicator appeared; the second person's avatar appeared and the "also viewing this task" note showed; a task created by the other person appeared on the board by itself; a task they moved changed column by itself; while text was being typed in the description, the other person's edit did not overwrite it and the warning appeared; Cancel then showed their text.

**Attachments coverage:** 28 end-to-end tests against real MinIO (round trip byte-for-byte, disguised files, oversized/empty/too many, traversal names, outsider and cross-organization probes, viewer and permission rules, archived projects, stored-file cleanup on task/project/organization delete); 18 file-validation unit tests (checked by deliberately breaking the code: 7 tests failed as they should); 7 web tests.

**Bugs found by testing and fixed during Phase 5:**

1. _Search treated `%` and `_` as wildcards_ (searching `%` matched everything) — found by an end-to-end test; now escaped (ADR-023).
2. _Dragging a card could drop it into the neighbouring column_ — found in the real browser; the card under the pointer now wins and each whole column is a drop target (+ regression tests).
3. _State copied from props inside effects_ (5 lint errors from React's rules) — rewritten with the recommended pattern.
4. A test of mine assumed 400 where the server correctly answers 403 (permissions are checked before validation).
5. shadcn CLI again added the stray `cn` package — removed (ADR-017).
6. _A Linux program file was accepted as a text file_ (its header bytes were valid text) — text detection now rejects binary control characters.
7. _Invisible characters typed literally in a source file_ were flagged by the linter — replaced with `\u` escapes.

**Manual browser check (2026-12-02), all worked:** projects list with real progress; Board with real drag and drop (server positions verified after each drop); task panel (status change, comment, History tab); a comment containing `<script>` and `<img onerror>` showed as literal text and nothing executed; List view with live search (`?q=` in the address); Calendar with overdue highlighting; dashboard numbers; global search with Enter opening the task and its "Blocked: waiting on PT-1" note.

## Next development task

Either finish Phase 6 with **shared documents (Yjs/Tiptap)**, or continue with **Phase 7** (comments with mentions, notifications).
**Phase 6 — real-time collaboration** (Socket.IO, presence, live board updates, then Yjs/Tiptap documents).
