# WorkSync — Implementation Status

_Last updated: 2026-12-03_

Rule: a feature moves to **Completed** only after it has been tested.

## Current phase

**Phase 7 — team communication: complete. Phase 6 gap closure (per-document sharing, restricted documents, document comments): complete.** Both are committed locally and not pushed. Next: Phase 8 (sprints).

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

## In progress

Nothing. Phase 7 is finished; the next task is below.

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

## Tests (run 2026-12-03)

| Suite                              | Command            | Result                      |
| ---------------------------------- | ------------------ | --------------------------- |
| API unit (12 suites)               | `npm test`         | **76 passed**               |
| Collaboration server (2 suites)    | `npm test`         | **26 passed**               |
| Web unit/component (14 files)      | `npm test`         | **75 passed**               |
| API end-to-end (9 suites, test DB) | `npm run test:e2e` | **251 passed**              |
| Lint, format, type-check, build    | `npm run lint` etc | pass (all three workspaces) |

**Phase 5 end-to-end coverage (86 tests):** project permissions, key rules, statistics from real tasks, archive/delete safeguards, **14 outsider probes per area** (projects and tasks), cross-organization access through your own URL, concurrent task numbering, Kanban moves including **45 insertions forcing renumbering**, dependency cycle detection (direct and indirect), filters/search/sort/pagination, comments permissions, archived read-only behavior.

**Documents coverage:** 17 API end-to-end tests (permissions per role, outsiders get 404 on every route including through their own organization URL, validation, cross-organization workspace/project refused, filters and `%` search, pagination, soft delete rules, archived projects read-only, project deletion keeps the document, versions and their isolation). 23 collaboration-server tests with real WebSocket editors against a real database (no cookie, forged, expired, wrongly signed and unsigned tokens, other organizations, missing/deleted documents, deactivated accounts and other websites all refused; two people editing at once merge without loss; content survives a server restart; Viewers and archived projects cannot change content; cursor names come from the database; named and automatic versions; version limit and pruning; removed members, deleted documents and changed rights close the connection; oversized documents refused) plus 3 settings tests. Checked by deliberately breaking four security rules (membership check, read-only mode, cursor-name override, origin check): 8 tests failed as they should. 4 web tests for restoring versions.

**Manual browser check (2026-12-03), all worked:** signed in as one person in the browser and edited from a script as a second person: created a document from the Documents page; typed in the real editor; the second person's paragraph appeared live; presence showed the second person by their real name even though the script claimed another name; a second tab showed the saved text and the first tab's caret labelled with the real name; saved a named version, typed extra text, restored the version and the extra text disappeared.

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

**Phase 8 — sprints and resources** per the roadmap (the Phase 6 gaps are done).
