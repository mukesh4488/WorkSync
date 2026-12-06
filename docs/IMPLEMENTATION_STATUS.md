# WorkSync — Implementation Status

_Last updated: 2026-12-07_

Rule: a feature moves to **Completed** only after it has been tested.

## Current phase

**Phase 14 — Testing & quality: all three slices built (ADR-035), waiting for your review. Phase 13 — AI: slices 1 and 2 built (ADR-034). Phase 12 — Analytics: complete and approved (ADR-033). Phase 11 — Notifications: complete in code and tests (slices 1 to 5, ADR-032). Phase 10 — Workflow automation: complete in code and tests (slices 1 to 8, ADR-031). Phase 9 — GitHub integration: complete in code and tests (real-GitHub verification needs your OAuth app and a public address; exact steps in `SETUP_GUIDE.md` section 3d). Phase 8 — sprints: complete (capacity and workload deliberately deferred). Phase 7 — team communication: complete. Phase 6 gap closure: complete.** All are committed locally and not pushed. Next: your review of Phase 14 and your decisions on its findings, then the next roadmap phase after your approval.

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

**Phase 9 — GitHub integration** (ADR-030). One GitHub connection per organization through OAuth; repositories attached to a workspace, each with its own webhook secret; signed, de-duplicated webhooks; pull request ↔ task links by task key in the title or branch; an opt-in per-project rule "merged pull request completes the task"; and the reusable background plumbing for Phase 10 (transactional outbox, BullMQ, a separate worker process, retries, failure records, idempotent handlers).

- _Database (additive; one safe relaxation):_ `github_integrations`, `github_oauth_states`, `github_repositories`, `github_events`, `task_github_links`, `outbox_events`, `projects.githubMergeCompletes` (default off), and `task_history.actorId` now allows empty (system changes). The database itself refuses: a link between a task and a repository of another workspace or organization, moving a repository to another workspace, a second connection per organization, a repeated delivery id per repository, an expired-before-created OAuth state, and a duplicate outbox key.
- _Security:_ tokens and webhook secrets are encrypted with AES-256-GCM (fresh 12-byte IV every time, the organization/repository id bound in as associated data, so a ciphertext copied elsewhere does not decrypt); OAuth state is random, single-use, stored only as a hash, expires in 10 minutes, and the callback needs the same logged-in person with the permission still held; the webhook checks the HMAC-SHA256 signature on the raw bytes with a constant-time comparison before parsing anything, per-repository secret, 2 MB limit, 300 requests a minute per address, repeat deliveries recognised, payload must name the repository; no token appears in any response, log, error or audit entry; only the title and branch of a pull request are used and only a few fields are stored (no description, no personal data).
- _API / worker:_ routes in `ARCHITECTURE.md` 9g; `npm run dev:worker` starts the worker. Merge handling uses `TasksService` (history, activity, position, completedAt, sprint numbers all go through the same rules), once per merge, never for finished, cancelled or archived-project tasks.
- _Web:_ Settings → Integrations (connect, disconnect, add/remove repositories per workspace, "not set up on this server" state, read-only view for other roles, result messages after returning from GitHub), project setting for merge-completes, a GitHub section in the task panel, "System" in task history, and GitHub entries in the project timeline.
- _Tests added:_ API unit 14 (encryption, configuration rules, task-key reading), API e2e 140 (13 database rules, 42 connection and permissions against a fake GitHub, 35 signed-webhook intake, 15 outbox/queue against real Redis, 35 events → links → merges including sprint stats and the frozen report), web 20. Security mutation checks that each made a test fail: removing the same-person, used-state and expiry checks (the used-state check and its burn are redundant by design; removing both fails), the permission re-check at the callback, the admin-access check, the organization filter on detach, the workspace-in-organization check, the account-switch guard, the signature check, the length/HMAC comparison, the repository-id match, the inactive-repository check, the outbox write, duplicate tolerance, stored-content reduction, the action filter, the CSRF exemption and the throttle (each necessary for the webhook to work and be safe), the size limit, `SKIP LOCKED`, the job id, exponential backoff, the "no handler fails at once" rule, the FAILED marking, the error length cap, the workspace filter on task lookup, the "merged stays merged" rule, the first-merge rule, the merge-event rule, the opt-in check, the event-status guard, the finished/cancelled/archived task guards, and the `source: github` marker. Two guards are redundant on purpose: the organization filter on task lookup (the repository's workspace already fixes the organization) and the database triggers behind the application checks.
- _Limits (by decision):_ only `pull_request` events are used (push, commit and branch events are ignored); no GitHub Enterprise Server; one GitHub account per organization; pull request authors are not mapped to WorkSync users; no notifications (Phase 11); old `github_events` and finished outbox rows are not pruned yet; a `FAILED` outbox row needs a manual reset to retry (SQL in `SETUP_GUIDE.md`); OAuth App scopes are broad (`repo`), a GitHub App with fine-grained permissions is future work; events for one pull request may be handled out of order when several workers run at once (a merged pull request always stays merged); live updates from the worker need Redis (otherwise changes show on refresh); the OAuth, hook-creation and real-delivery paths are verified against a fake GitHub and signed fixtures only, not against github.com, until you run the steps in `SETUP_GUIDE.md`.

## In progress

Nothing in code. Waiting on you for the manual real-GitHub check (`SETUP_GUIDE.md` 3d, step 6): it needs your OAuth app credentials and a public address.

## Deferred

- **Not built:** a trash/recovery screen for deleted documents, image and file embedding in documents, searching inside document text, comments anchored to text ranges or with replies, sharing with groups or by link.
- **Mentions and notifications** for comments, assignments and chat — notifications are Phase 11. Phase 7 stores chat mentions but sends no notifications.
- **Chat items outside the Phase 7 scope:** file attachments in messages, group conversations (more than two people in a direct message), searching message text, emoji reactions. No phase is assigned to them yet.

## Known bugs / limitations

- Documents: one collaboration server only (documents live in its memory while open; several servers need the Hocuspocus Redis extension, ADR-026); no throttling of edit messages per connection yet (only a 2 MB message cap); editing offline in a browser works until the page is closed, but changes are not stored across page reloads (no local database yet); the live "X is viewing this task" and the document presence are separate systems; two tabs of the same person show as two cursors and the person appears in their own tab's list.
- Live updates: one API server only (rooms and presence live in memory; several servers need the Redis adapter, ADR-025); a person added to an organization through an invitation sees the change on their next page load, not live; each change refreshes the whole organization's open screens (simple and safe, not the most economical).
- Attachments: no malware scanning, no storage quota per organization, no image thumbnails/preview (files download only); an interrupted delete can leave an orphaned stored file (harmless, unreachable).
- Invitation links must be shared by hand; emails are not verified (Phase 11).
- Background jobs: one Redis, no clean-up job for finished outbox rows and old GitHub events; see the Phase 9 limits.
- Rate limiter is in-memory — move to Redis before multiple API instances (ADR-015).
- The board loads up to 200 tasks per project view; beyond that it says so and asks to filter.
- Overdue and "today" use the server's UTC date, not each user's time zone.
- Search is simple "contains" matching (no ranking or full-text index).
- Subtasks count as tasks in project statistics.
- No dark mode; single JavaScript bundle with no code splitting (about 1,790 kB, 518 kB gzipped; guarded by a size budget, see Phase 14 findings); logged-out page loads log two expected 401s.
- **A refresh whose answer is lost signs the person out** (Phase 14 finding 1, decision pending, ADR-035 point 9): refresh tokens are replaced on every refresh and a replaced token ends the session (strict reuse detection is kept on purpose), so a tab reloaded or closed, or a network that drops, at the exact moment of a refresh leaves the browser with a dead token and the person must sign in again; each case also writes one "reuse detected" audit row. No data is lost or exposed. Shown by an expected-failure browser test.
- npm audit: 3 "high" findings in `effect`, reachable only via the Prisma CLI config loader (dev tooling).
- No Swagger/OpenAPI docs yet (Phase 16).

## Tests (run 2026-12-07, end of Phase 14)

| Suite                           | Command                  | Result                                                      |
| ------------------------------- | ------------------------ | ----------------------------------------------------------- |
| API unit (28 suites)            | `npm test`               | **292 passed**                                              |
| API end-to-end (43 suites)      | `npm run test:e2e`       | **1058 passed**, 0 failed (S3 stand-in; real MinIO not run) |
| Collaboration server            | `npm test`               | **39 passed**                                               |
| Web unit/component (30 files)   | `npm test`               | **333 passed**                                              |
| Browser (Playwright, Chromium)  | `npm run test:browser`   | **64 passed** (63 normal + 1 expected failure, see below)   |
| Type-check, lint, format, build | `npm run test:all` steps | pass (`npm run test:all` exited 0)                          |

Since Phase 14 the formerly failing "MinIO" tests run against an in-process S3 stand-in (details below). That stand-in proves WorkSync's own logic only; **nothing in this table was run against a real MinIO.** The queue and event tests need a local Redis (`REDIS_URL`); they use a private key prefix per run.

- **Phase 13 is complete in code and tests** (ADR-034), pending your review. Known limits: no call to the real Anthropic API has been made (no key; the provider is tested against a mocked `fetch`), no streaming, no saved summaries, fixed risk thresholds, no chat or document summaries; placement on the sprint page and task sheet is covered by type checking and the panel tests, not by page-level tests.

## Phase 14 progress (slices 1 to 3 done, nothing pushed)

- **The 19 known "MinIO" failures were investigated, not accepted.** Cause: this environment has no `S3_*` settings, no Docker and no way to download MinIO, so storage answered 503 and 18 attachment tests plus 1 realtime test (it uploads a file) failed. That also meant 18 security-relevant attachment tests had never run here. Fix: an in-process S3-compatible double (`apps/api/test/fake-s3.ts`, no new dependency) used whenever `S3_ENDPOINT` is not set, with its limits written in its header (no signature checks, no policies, no TLS, no MinIO-specific behaviour). The suites now pass without MinIO; two new tests cover "storage down gives 503 and no database row" and "stored keys never contain a client file name". **Real-MinIO verification is still required before release** (`SETUP_GUIDE.md` 3b).
- **Slice 1 (done):** `route-inventory.e2e-spec.ts` (18 tests, ADR-035): every one of the 140 registered routes is checked against reviewed exception lists and called as anonymous, wrong-CSRF, foreign origin, non-member and every role lacking the permission; read access of every allowed role is confirmed on all GET routes. 6 of 6 applicable mutations (dropped permission, weakened permission, CSRF check, origin check, outsider answer, skipped permission check) are caught. `cross-service.e2e-spec.ts` (4 tests, stable over 3 runs): webhook to workflow to assignee notification; a workflow that really fails notifies its creator once; duplicate delivery runs once; Redis down then back loses nothing. Existing deep coverage for webhooks (27 + 35), workflow engine and runner, queue, notifications and AI was reviewed and not duplicated.
- **Defects found in slice 1:** none in product code. Everything the new inventory and chain tests checked already held.
- **Not in slice 1 (by design):** collaboration with an API-issued login cookie is covered in slice 2 (a real browser logs in through the API and opens a document on the collaboration server). The collaboration suite (39 tests) already covers access, restricted documents, revoked access and limits against its own database.
- **Result after slice 1:** API e2e **1055 passed, 0 failed (42 suites)**.

### Phase 14, slice 2 (done): browser end-to-end tests

- `e2e/` with `playwright.config.ts`, a global setup (fresh `worksync_e2e` database, migrations, background worker), a support layer that seeds through the API, and **16 journeys in 9 files**, all passing in about 30 seconds: sign up, create an organization, sign out, sign in and return to the page you wanted; wrong password; **automatic token refresh** (an expired access token is replaced by exactly one shared refresh and the person stays signed in; a change made with an expired token is refreshed, retried and saved; a revoked refresh token ends the session; no cookie goes to the login page); invitation by link, accept, one-time use and a link for another e-mail refused; project board (create a task, comment, move it, saved after reload; a viewer cannot create and the server refuses it); another organization's links show nothing and the API answers 404; **two browsers editing one document at once** with the real collaboration server and the API's login cookie, saved and reloaded; a restricted document closed to a member; **live chat** between two people and a private channel closed to a third; **a task created in the browser runs a real automation through the queue and worker, and the assignee's bell updates live and links to the task**; analytics numbers equal the real tasks; AI shows "not set up" while measured risks still work; a sprint started and completed in the page, status confirmed on the server.
- Mutation checks: breaking the web client's refresh fails 2 of the 4 refresh journeys (the other two do not use it); showing "New task" to viewers fails the board journey.
- Setup change in product code: only `apps/web/vite.config.ts` now reads `WORKSYNC_API_URL` / `WORKSYNC_COLLAB_URL` (defaults unchanged) so the test stack can use other ports. Dependency added: `@playwright/test` (dev).
- Defects found in slice 2: none in product code. Test selectors needed adjusting to how the pages are really built (for example, a newly created task opens its side panel at once).

### Phase 14, slice 3 (done): performance, responsive, stability

- **Performance guards** (`performance.e2e-spec.ts`, 3 tests): 15 list and detail endpoints are called with 20 and with 400 rows; the number of database statements must not grow with the data and must stay inside a written budget, response sizes and page caps are enforced, and a task with 150 extra comments costs the same statements. No timings are asserted. One endpoint is allowed bounded growth (see finding 2).
- **Responsive checks** (`responsive.spec.ts`, 46 tests): the main pages at phone (390 px), tablet and laptop widths: no sideways scrolling, navigation reachable, actions not clipped. **Defect found and fixed:** the document page toolbar overflowed a phone (`flex-wrap` added in `document-page.tsx`).
- **Bundle guard** (`bundle.spec.ts`): fails if the built site passes 1,950 kB raw or 560 kB gzipped (now 1,792 kB and 518 kB). The earlier "~890 kB" figure in this file was out of date.
- **`npm run test:all`** runs type-check, lint, format check, build, all unit tests, the API end-to-end suites and the browser suite in one command.

### Phase 14 stability run and the token-refresh failure

Three full rounds, each: API e2e, browser, web, collaboration, API unit. The run was done twice: once before the fix and once after it.

| Run               | Round | API e2e | Browser                   | Web | Collab | API unit |
| ----------------- | ----- | ------- | ------------------------- | --- | ------ | -------- |
| Before the fix    | 1     | 1058    | 62 passed, **1 failed**   | 333 | 39     | 292      |
| Before the fix    | 2     | 1058    | 63 passed                 | 333 | 39     | 292      |
| Before the fix    | 3     | 1058    | 63 passed                 | 333 | 39     | 292      |
| **After the fix** | 1     | 1058    | 64 passed (incl. 1 xfail) | 333 | 39     | 292      |
| **After the fix** | 2     | 1058    | 64 passed (incl. 1 xfail) | 333 | 39     | 292      |
| **After the fix** | 3     | 1058    | 64 passed (incl. 1 xfail) | 333 | 39     | 292      |

Before the fix, round 1 had the one browser failure described next. After the fix there are three consecutive clean rounds (the browser total is 64 because the known-limitation test was added; it is an expected failure and counts as passed).

- **Failing test:** `token-refresh.spec.ts` › "an expired access token is replaced quietly, once, and the person stays signed in": the person was sent to `/login` instead of staying signed in.
- **Root cause (found with request logs and the `refresh_tokens` table, about 4 to 7% of runs):** the test expired the cookie and called `page.reload()` while the old page was still alive. In some runs the old page itself sent a request with the expired token, got 401 and started a refresh; the reload cut that request off, so the browser never received the new cookies, but the server had already replaced the refresh token (two tokens in one family, the first revoked about 0.3 s after creation). The reloaded page then presented the replaced token and was correctly refused. Not port or process interference, and not a bug in the web client's refresh sharing.
- **Classification:** a test-fixture race **plus** a real product weakness (finding 1).
- **Fix (no sleeps, no weaker assertions, no retries):** the page is closed (`about:blank`) before the cookie is expired and the dashboard is then opened fresh, so only the new page can refresh; the assertion `refreshCalls == [200]` is unchanged. The second refresh test now registers its wait before the expiry. 80 repeats of each of the two affected tests: 160 of 160 passed (previously 3 failures in 80).
- **Known-limitation test:** `a refresh whose answer was lost does not sign the person out` reproduces finding 1 without timing luck (the refresh is made from another client with the browser's token, then the browser reopens) and is marked `test.fail()`. It shows as "✘ ... (known limitation)" in the reporter and counts as passed; when finding 1 is fixed it will begin to fail and must then be un-marked.

### Phase 14 results

- **Slices:** 1 backend integration, tenant isolation, authorization (route inventory, cross-service chains, S3 stand-in) · 2 browser end-to-end · 3 performance, responsive, stability.
- **Browser journeys (17 tests in 9 files; the 64 browser tests are these 17, 46 responsive checks and 1 bundle guard):** sign-up, organization, sign-out, sign-in with return; wrong password; token refresh (4 behaviours + the known limitation); invitations; project board; another organization's links; two browsers editing one document; restricted document; live chat and private channel; task to automation to live notification; analytics; AI not set up; sprint start and completion.
- **Coverage claims:** route inventory covers all 140 registered routes by method, permission, CSRF and origin rules; cross-service coverage is 4 chains through real Redis, queue and worker; collaboration is covered both by its own 39 tests and by the two-browser journey.

### Phase 14 findings (decisions needed; none changed without you)

1. **Lost refresh answer signs the person out** (see Known limitations; classified: should fix before deployment, small). The grace-window idea was rejected and reuse detection is unchanged. An idempotent refresh (random one-time client key; the new token derived from the old token and that key, so a retry reproduces the same token and any other replay is still theft) is the candidate design, described in ADR-035 point 9. It is **not implemented**; it waits for your approval.
2. **The unread-notification count checks access once per unread row it reads** (at most 100 rows are read; the number shown stops at 99, "99+"). Measured: about 104 statements per call with 100 task-assignment notifications. Chat-mention notifications need two queries per row, so up to roughly 200 statements; that is estimated from the code, not measured, and the performance test seeds task assignments only. The cost grows with how many unread rows the person has, bounded at 100. Classified: acceptable limitation. A later fix would batch the access checks per type; no change is planned.
3. **One 1.79 MB JavaScript file (uncompressed; about 515 KiB gzipped), no code splitting.** Classified: acceptable limitation. About a third of it is the document editor. The size guard stops it growing unnoticed; lazy loading is only worth doing if first-load time proves a problem. **Phase 15 must include** compression (gzip and Brotli), long-lived immutable caching for the hashed files and `no-cache` for the HTML page (see `PROJECT_ROADMAP.md`).
4. **Real MinIO has not been run.** Before release, run the attachment tests with MinIO and `S3_ENDPOINT` set (`SETUP_GUIDE.md` 3b).

Other limits: Chromium only, no visual regression, no accessibility audit, no load testing with time targets, no real GitHub or Anthropic API calls.

## Next development task

Your decision on the idempotent-refresh design (finding 1). Phase 15 has not been started; its web-serving requirements are recorded in `PROJECT_ROADMAP.md`.
