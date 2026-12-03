# WorkSync — Implementation Status

_Last updated: 2026-12-02_

Rule: a feature moves to **Completed** only after it has been tested.

## Current phase

**Phase 5 — Projects and tasks: implemented and tested, EXCEPT file attachments (deferred, see below). Awaiting owner review.**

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

## In progress

Nothing.

## Deferred / not done in Phase 5

- **File attachments** — storage is ready (MinIO verified) but uploads are not built. Needs size/type limits, content sniffing, safe filenames, authorised downloads with `nosniff`, cleanup of stored files when tasks/projects/organizations are deleted, tests and UI. Planned as the next slice.
- **Real-time board updates** — the board refreshes after actions and when the window regains focus; live updates for other users arrive with Socket.IO in Phase 6.
- **Mentions and notifications** for comments/assignments — Phases 7 and 11.

## Known bugs / limitations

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

## Tests (run 2026-12-02)

| Suite                              | Command            | Result                      |
| ---------------------------------- | ------------------ | --------------------------- |
| API unit (9 suites)                | `npm test`         | **43 passed**               |
| Web unit/component (9 files)       | `npm test`         | **45 passed**               |
| API end-to-end (6 suites, test DB) | `npm run test:e2e` | **184 passed**              |
| Lint, format, type-check, build    | `npm run lint` etc | pass (all three workspaces) |

**Phase 5 end-to-end coverage (86 tests):** project permissions, key rules, statistics from real tasks, archive/delete safeguards, **14 outsider probes per area** (projects and tasks), cross-organization access through your own URL, concurrent task numbering, Kanban moves including **45 insertions forcing renumbering**, dependency cycle detection (direct and indirect), filters/search/sort/pagination, comments permissions, archived read-only behavior.

**Bugs found by testing and fixed during Phase 5:**

1. _Search treated `%` and `_` as wildcards_ (searching `%` matched everything) — found by an end-to-end test; now escaped (ADR-023).
2. _Dragging a card could drop it into the neighbouring column_ — found in the real browser; the card under the pointer now wins and each whole column is a drop target (+ regression tests).
3. _State copied from props inside effects_ (5 lint errors from React's rules) — rewritten with the recommended pattern.
4. A test of mine assumed 400 where the server correctly answers 403 (permissions are checked before validation).
5. shadcn CLI again added the stray `cn` package — removed (ADR-017).

**Manual browser check (2026-12-02), all worked:** projects list with real progress; Board with real drag and drop (server positions verified after each drop); task panel (status change, comment, History tab); a comment containing `<script>` and `<img onerror>` showed as literal text and nothing executed; List view with live search (`?q=` in the address); Calendar with overdue highlighting; dashboard numbers; global search with Enter opening the task and its "Blocked: waiting on PT-1" note.

## Next development task

Either (a) the **attachments slice**, or (b) **Phase 6 — real-time collaboration** (Socket.IO, presence, live board updates, then Yjs/Tiptap documents). Recommended: attachments first, since it completes Phase 5's scope.
