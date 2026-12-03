# WorkSync — Implementation Status

_Last updated: 2026-12-03_

Rule: a feature moves to **Completed** only after it has been tested.

## Current phase

**Phase 8 — sprints: complete (capacity and workload deliberately deferred). Phase 7 — team communication: complete. Phase 6 gap closure: complete.** All are committed locally and not pushed. Next: Phase 9 (GitHub integration), per the roadmap.

_Phase numbers follow `PROJECT_ROADMAP.md` (the authority): 7 Team communication · 8 Sprints and resources · 9 GitHub · 10 Workflow automation · 11 Notifications. Earlier notes that called "comments, mentions and notifications" Phase 7, or put chat in Phase 8, were wrong and have been corrected._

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

**Phase 6 — shared documents** (ADR-026)

_Database:_ migration `add_documents` (additive): `documents` and `document_versions`.

_Collaboration server (`apps/collaboration`, port 4001):_ Hocuspocus (Yjs) server. Signs people in with the same login cookie; access is decided from the database (organization member with read rights; Viewers and documents of archived projects are read-only; deleted documents and other organizations are refused with the same answer as "not found"); connections from other websites are refused; cursor names are set by the server so nobody can pose as someone else; access is re-checked regularly (every 10 seconds since ADR-028) and removed or deactivated people are disconnected; saves to PostgreSQL shortly after each edit and when the last person leaves; automatic versions (at most every 10 minutes, only when there is content) and named versions (rate limited); at most 50 versions per document; documents over 5 MB are refused and people disconnected, keeping the last good copy.

_API:_ document list (search, workspace/project filters, pagination), open, create, rename, delete (soft; author or project manager), version list and version content. Same tenant isolation and permission rules as the rest of the API; documents of an archived project are read-only.

_Frontend:_ **Documents** page (list, search, create with optional project), editor with toolbar (headings, bold/italic/strike/code, lists, quote, undo/redo), live changes and cursors of other people with their real names, presence avatars, an honest save status ("All changes saved", "Saving…", "Offline…", "View only"), version history panel (save a named version, restore an older one for everyone; the current content is saved first), rename, delete, read-only presentation.

**Phase 7 — team communication** (ADR-027)

_Database:_ migration `add_chat` (additive): `channels`, `channel_members`, `messages`, `message_mentions` and their enums. The database itself enforces the shape of a channel (CHECK), that a reply points to a top-level message of the same channel (composite foreign key), that a message belongs to a channel of the same organization, one direct message per pair of people, and unique channel names per workspace. No existing table was changed.

_Backend:_ public channels, private channels and two-person direct messages; browse, join, leave, rename, delete; private-channel owner adds and removes members (owner passes on when the last owner leaves); messages with threads (one level), edit, delete (text erased at once), cursor-paged history, mentions (only channel members), unread counts and mark-read. A channel you may not see answers 404 like a missing one; Viewers cannot write; org Owners and Admins cannot read or change private channels or others' direct messages. Leaving or being removed from the organization removes channel access immediately. Live: `channel:{id}` rooms joined only after the same access check, `chat:message` (data), typing indicators (rate limited), online status, `chat:evicted` when access ends (live connections are removed from the room at once). Message POST is rate limited. Channel changes are audited.

_Frontend:_ **Messages** page: channel and direct-message list with unread badges and online dots, browse/join, new channel and new message dialogs, conversation view with day separators, grouped messages, "load earlier", edit/delete (buttons only where allowed), threads panel, composer (Enter sends, @mention suggestions from channel members only, plain text), typing indicator, channel details (members, rename, add/remove people, leave, delete), unavailable-conversation state, mobile list/view switching. Messages are always displayed as text.

_Tests added:_ API unit 35 (access policy 30, online tracker 5), e2e 101 (channels 37, messages 37, chat real-time with real sockets 27), web 51. Privacy and revocation were checked by mutation: each deliberate break (channel visibility, org-removal cleanup, message lookup ignoring the channel, mention filter, delete keeping text, list visibility, room join check, room eviction, typing check, room drop on org removal) was caught by a test. Full results: API unit 111, API e2e 333 pass, web 126, collaboration 26; typecheck, lint, format and build clean.

_Not run here:_ the 19 e2e tests that need a MinIO storage server (all of `attachments.e2e-spec.ts` and the "uploads" real-time test) fail in this environment only because MinIO is not running; they are unrelated to Phase 7 and passed in earlier sessions.

_Known limits:_ one API server (rooms and online status are in memory); no message search; no unread badge on the sidebar Messages item; mentions are stored but notify nobody (Phase 11); a browser joins the live rooms of at most 150 of its own conversations; private-channel content is not recoverable by admins (deliberate).

**Phase 6 gap closure — document sharing, restricted documents, document comments** (ADR-028)

_Database:_ migration `add_document_sharing` (additive; nothing dropped or rewritten): `documents.restricted` (default false, so every existing document stays open), `document_permissions` (person + level View/Comment/Edit), `document_comments` (with a database rule against blank or oversized text).

_Access rule:_ one pure function (`documentLevel` in `packages/shared`) used by both the API and the collaboration server. Open documents behave as before. A restricted document can be opened only by its author, organization Owners/Admins and the people it was shared with; everyone else gets "not found" everywhere (list and total, record, versions, comments, share routes, live connection). Shares never exceed the person's role (Viewers stay read only), archived projects stay read only, and only the author and Owners/Admins can share, so sharing cannot be used to climb to more rights. Leaving or being removed from the organization deletes the person's shares.

_API:_ restrict/unrestrict, list/give/change/remove shares (audited), comments (list, add with a 30 per minute limit, edit own, resolve/reopen, delete own or as document author/admin).

_Collaboration server:_ same rule; View/Comment people get a read-only connection; connections are re-checked every 10 seconds (was 30) and closed when access is lost or the level changes.

_Frontend:_ Share dialog (restricted switch, people with access, add/change/remove, role-limited levels), Comments panel (plain text, resolve/reopen, edit, delete, show resolved), "Restricted" badge in the list and the document, notices for comment-only and view-only access, editing disabled unless the server says EDIT.

_Tests added:_ API unit 23 (access rule, every role and share combination), API e2e 38 (isolation, 404-identical answers, escalation attempts, Viewer ceiling, archived projects, comment cross-document probes, membership removal), collaboration 13 (live refusal, levels, revocation, schedule), web 13. Mutation checks, each caught by tests: invisible documents let through, list showing restricted documents, ignoring the role ceiling, comment lookup ignoring the document, anyone able to share, shares surviving member removal, live server ignoring "restricted", live server ignoring read-only levels. Full results: API unit 134, API e2e 371 pass (19 need MinIO, below), collaboration 39, web 139; typecheck, lint, format, build clean.

_Limits:_ a document is restricted for everyone at once (no groups, folders or link sharing); comments are on the whole document (no text anchors, no replies); no notification when shared with or mentioned (Phase 11); after access is removed, the live connection closes within 10 seconds, and content already in the person's browser cannot be taken back; share lists and comments are not pushed live (they refresh on the next change or reload).

**Phase 8 — sprints** (ADR-029). Workspace-level sprints that can hold tasks from several projects of that workspace; planned → active → completed; one active sprint per workspace; adding a task keeps its status; only `sprint:manage` (Project Manager, Admin, Owner) plans and manages, everyone in the organization can read.

- _Database (additive, existing data untouched):_ `sprints`, `sprint_tasks`, `sprint_events`, `tasks.estimate` (nullable, 0–100). The database itself enforces: one active sprint per workspace, one open sprint per task (both safe under simultaneous requests), same-organization and same-workspace links, no subtasks, valid dates, a completed sprint is frozen (its report and task outcomes can no longer be changed), and the history log is append-only and keeps task ids after a task is deleted.
- _API:_ sprint CRUD, start, complete with carry-over, plan (add/remove tasks), stats with burndown, frozen report, history, velocity; task list filters `sprintId` (`none` = backlog) and `workspaceId`; `estimate` and `sprint` on tasks. Reference: `ARCHITECTURE.md` section 9f.
- _Web:_ Sprints list (grouped, velocity chart), sprint page with Board (drag changes status only; cards sorted by priority because task order is per project), Planning (sprint tasks and backlog), Overview (numbers, burndown, history) and, once completed, the frozen Report; complete dialog that forces a choice for unfinished work; dashboard "Active sprint" card; estimate field and sprint link in the task panel.
- _Tests added:_ API unit 23 (lifecycle rules, schemas, burndown maths), API e2e 90 (19 database-rule, 24 sprint CRUD/lifecycle/permissions, 12 planning, 18 completion/reports/stats, plus the existing task suites re-run), web 18. Every security and integrity test was proved by mutation: removing the permission decorator, the organization filter, the workspace or subtask check, the one-open-sprint check, the carry-over rules, the row lock together with the final guard, or the organization filter on velocity each made a test fail. Two guards (the `PLANNED` condition on delete and the row lock) are redundant with a second guard on purpose; removing either alone changes nothing, removing both fails the concurrency test.
- _Limits (by decision):_ capacity and workload per person are not built (designed in `DATABASE_DESIGN.md`); the burndown uses the task's current estimate, not its history, and a task deleted mid-sprint drops out of the live chart (the frozen report keeps it); a sprint holds at most 500 tasks and runs at most 92 days; "today" is the server's UTC date; sprints are not pushed live separately (the existing organization-wide live refresh updates open sprint pages).

## In progress

Nothing. Phase 8 is complete; see the Phase 8 entry under Completed features.

## Deferred

- **Not built:** a trash/recovery screen for deleted documents, image and file embedding in documents, searching inside document text, comments anchored to text ranges or with replies, sharing with groups or by link.
- **Mentions and notifications** for comments, assignments and chat — notifications are Phase 11. Phase 7 stores chat mentions but sends no notifications.
- **Chat items outside the Phase 7 scope:** file attachments in messages, group conversations (more than two people in a direct message), searching message text, emoji reactions. No phase is assigned to them yet.

## Known bugs / limitations

- Documents: one collaboration server only (documents live in its memory while open; several servers need the Hocuspocus Redis extension, ADR-026); no throttling of edit messages per connection yet (only a 2 MB message cap); editing offline in a browser works until the page is closed, but changes are not stored across page reloads (no local database yet); the live "X is viewing this task" and the document presence are separate systems; two tabs of the same person show as two cursors and the person appears in their own tab's list.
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

## Tests (run 2026-12-03, after Phase 8)

| Suite                           | Command            | Result                                                  |
| ------------------------------- | ------------------ | ------------------------------------------------------- |
| API unit (17 suites)            | `npm test`         | **157 passed**                                          |
| API end-to-end (17 suites)      | `npm run test:e2e` | **444 passed**, 19 need MinIO (attachments, 1 realtime) |
| Collaboration server (2 suites) | `npm test`         | **39 passed**                                           |
| Web unit/component (23 files)   | `npm test`         | **157 passed**                                          |
| Lint, format, type-check, build | `npm run lint` etc | pass (all workspaces)                                   |

The 19 MinIO failures need the object-storage container, which this environment does not run; they are unrelated to Phase 8 and failed identically before it.

## Next development task

**Phase 9 — GitHub integration** per the roadmap. Capacity and workload (from Phase 8) can be scheduled any time; the design is in `DATABASE_DESIGN.md`.
