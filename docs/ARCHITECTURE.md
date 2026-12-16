# WorkSync — Architecture

## 1. Overview

WorkSync is a multi-tenant engineering collaboration platform. It is a **modular monolith** (one API) plus two helper processes (collaboration server, worker), a React frontend, PostgreSQL, Redis and S3-compatible storage.

```
Browser (React) ──REST──────▶ api (NestJS) ──▶ PostgreSQL
      │                          │  └─ Socket.IO gateway (chat, presence, board events)
      ├──WebSocket (Yjs)──▶ collaboration (Hocuspocus) ──▶ PostgreSQL
      │                          │
      │            outbox ───▶ BullMQ ───▶ Redis
GitHub ──webhook──▶ api                      │
                                             ▼
                                        worker (workflows, notifications, GitHub events, AI jobs)
Files ──▶ S3-compatible storage (MinIO locally)
```

## 2. Folder responsibilities

| Folder                   | Responsibility                                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web`               | React + Vite + TypeScript UI. Never holds secrets. Calls `api` over REST and connects to Socket.IO and the collaboration server. |
| `apps/api`               | NestJS. Authentication, authorization, business logic, REST, Socket.IO gateway, GitHub webhook endpoint, queues jobs.            |
| `apps/collaboration`     | Hocuspocus Yjs server. Verifies the user may open a document, loads/saves Yjs state, shows presence/cursors.                     |
| `apps/worker`            | BullMQ processors: workflow execution, notification delivery, GitHub event processing, scheduled jobs, AI jobs.                  |
| `packages/database`      | Prisma schema, migrations, generated client, seed script.                                                                        |
| `packages/shared`        | Zod schemas, enums (roles, statuses, priorities), DTO types used by frontend and backend.                                        |
| `packages/config`        | Shared ESLint, Prettier and TypeScript configs.                                                                                  |
| `infrastructure/docker`  | Dockerfiles, Compose helpers.                                                                                                    |
| `infrastructure/scripts` | Helper scripts (setup, reset DB, etc.).                                                                                          |
| `docs/`                  | Project documentation.                                                                                                           |

## 3. Backend modules (inside `apps/api/src/modules`)

`auth`, `users`, `organizations`, `invitations`, `workspaces`, `projects`, `tasks`, `comments`, `attachments`, `sprints`, `documents`, `channels`, `messages`, `notifications`, `activity`, `github`, `workflows`, `analytics`, `ai`, plus `common` (guards, filters, pipes) and `realtime` (Socket.IO gateway).

**Module rules**

1. A module owns its tables; other modules use its exported service, never its Prisma queries.
2. Controllers are thin: validate (DTO) → call service → return.
3. Services contain business rules and always receive the acting user + organization.
4. Cross-module reactions happen via domain events (outbox), not direct calls.

## 4. Security layers (request path)

1. **Helmet / CORS / rate limiting** (global).
2. **JwtAuthGuard** — reads the access cookie, loads user. Routes are private by default; `@Public()` opts out.
3. **MembershipGuard** — resolves `organizationId` from route, loads caller's role. 403 if not a member.
4. **RolesGuard / permission policies** — e.g. `@RequirePermission('task:update')`.
5. **Service-level tenant filter** — every query includes `organizationId`.
6. **Audit log** for sensitive actions (role change, delete, invite, integration connect).
7. Errors pass through a global filter: no stack traces or internals to clients.

### Role permission matrix (initial)

| Capability                                 | Owner | Admin | PM  | Developer | Member | Viewer |
| ------------------------------------------ | :---: | :---: | :-: | :-------: | :----: | :----: |
| Delete organization / transfer ownership   |   ✔   |       |     |           |        |        |
| Manage members & roles                     |   ✔   |   ✔   |     |           |        |        |
| Manage workspaces, integrations, workflows |   ✔   |   ✔   |     |           |        |        |
| Create/edit/archive projects, sprints      |   ✔   |   ✔   |  ✔  |           |        |        |
| Create/edit tasks, documents, messages     |   ✔   |   ✔   |  ✔  |     ✔     |   ✔    |        |
| Read everything they are a member of       |   ✔   |   ✔   |  ✔  |     ✔     |   ✔    |   ✔    |

(Exact permission strings are defined in `packages/shared` during Phase 2/4 and tested.)

## 5. Real-time design

- **Implemented (Phase 6, ADR-025):** Socket.IO in `api` at `/api/v1/socket.io`; rooms `org:{id}`, `project:{id}`, `user:{id}`; events `org:changed` (ids only), `presence:update`, `org:evicted`; browser messages `org:join`, `project:join`, `project:leave`, `presence:focus` (all acknowledged). Redis adapter and `channel:` rooms are not built yet.
- **Built in Phase 7 (ADR-027):** `channel:{id}` rooms (joined only after a database check of channel access), and the browser messages `chat:join`, `chat:leave`, `chat:typing`; server events `chat:message` (carries the message, sent only to that channel's room), `chat:typing`, `chat:channels` (ids only), `chat:online`, `chat:evicted`.
- **Socket.IO** (in `api`): authenticated on connect via cookie. Rooms: `org:{id}`, `project:{id}`, `channel:{id}`, `user:{id}`. Join is allowed only after a permission check. Redis adapter enables multiple API instances.
- **Implemented (Phase 6, ADR-026):** the Hocuspocus server in `apps/collaboration` (port 4001, reached by the browser at `/collab`), Tiptap in the browser, document records and versions through the REST API (below).
- **Yjs / Hocuspocus** (in `collaboration`): `onAuthenticate` checks session + document permission. State stored as binary Yjs update in `Document`; periodic `DocumentVersion` snapshots for history/restore. Awareness protocol provides presence and live cursors. Offline edits merge on reconnect (CRDT).

## 6. Workflow engine

```
Change happens in a service ──(same DB transaction)──▶ OutboxEvent row
Dispatcher ──▶ BullMQ "events" queue ──▶ worker finds enabled matching workflows
   ──▶ checks idempotency key (workflowId + eventId) ──▶ WorkflowExecution (QUEUED)
   ──▶ evaluate conditions ──▶ run actions in order, each permission-checked
   ──▶ logs per step (WorkflowExecutionLog) ──▶ status SUCCESS / FAILED
Retries: exponential backoff, max attempts; manual retry only for safe (idempotent) actions.
```

Actions run as a "system actor" limited to the workflow's organization.

**Task events (Phase 10, slice 2).** `TasksService` writes a `task.created`, `task.status_changed` or `task.assigned` row to the outbox in the same transaction as the change (`apps/api/src/tasks/task-events.service.ts`). An event is written only for a real change: the task row is locked and re-read inside the transaction, so a repeated or simultaneous identical request writes one event. Each event has a key made from the change itself (the task, or its task-history row), so one change can never produce two events. The payload (`taskEventPayloadSchemaV1`, in `packages/shared`) holds ids and the status pair only, plus the actor (a person, or `system` with a source) and the workflow chain (depth and ancestor workflow ids; a change made by a workflow is one level deeper).
**Matching and queuing (Phase 10, slice 3).** `WorkflowEngine` (`apps/api/src/workflows/workflow-engine.service.ts`) is the handler registered for each task event type. For one event it finds the ENABLED workflows of that organization with that trigger type whose scope covers the event's project (the whole workspace, or exactly that project), applies the trigger options (from/to status, assigned person), refuses a workflow that would exceed chain depth 3 or is already in the event's chain, and creates one `WorkflowExecution` per workflow with its own copy of the definition. The database rule `UNIQUE(workflowId, eventId)` (the event id is the outbox message id) makes a repeated or simultaneous delivery create nothing new. Each execution is created together with its own `workflow.execution.run` outbox message in one transaction, one transaction per workflow, so one failing workflow never blocks the others; if any failed, the event is retried and only the missing ones are created. Events of an archived project, and workflows that are switched off, never run.
**Running an execution (Phase 10, slice 4).** `WorkflowRunner` (`apps/api/src/workflows/workflow-runner.service.ts`) handles each `workflow.execution.run` message. One run is ONE database transaction that locks the execution row (`FOR UPDATE SKIP LOCKED`): a second worker gets "busy" and does nothing, so the same execution never runs twice at once. Order of work: (1) a finished run (SUCCEEDED, SKIPPED, FAILED) is left alone; a FAILED run waits for the manual retry of a later slice; (2) the saved definition and event are re-validated; (3) scope is checked: the workflow must cover the event's project, the project must be in the organization and not archived, the workflow still enabled, the task still in that project (otherwise the run is SKIPPED with the reason in `error`, or FAILED if the scope itself is wrong); (4) conditions are judged once, on the task as it is now, before the first action (a resumed run does not judge them again, because its own earlier steps may have changed the task); (5) actions run in order. Each action runs inside a savepoint with the run's transaction, and its changes, its log line and the advanced `nextStep` are committed together. A failed action is undone alone; the steps before it are kept and saved. A permanent error (`PermanentActionError`, or an action without a handler) ends the run FAILED at once. Any other error saves the progress, puts the run back to QUEUED and throws, so the Phase 9 queue retries it with backoff; the retry resumes at the failed step and never repeats one that succeeded. After the last queue attempt the run becomes FAILED ("Gave up after N tries"), stays available for manual retry, and the queue job itself ends normally. Log lines keep only safe facts (ids, small outcome); an unexpected error shows only its class name, the details go to the server log. Actions come from `WorkflowActionRegistry`; slice 5 registers the five approved task actions (none exist yet, so a real run currently fails with "This action is not available"). `WorkflowRecovery` re-queues executions that are still QUEUED (or interrupted RUNNING) after 5 minutes with no recent run message, at worker start-up and every 5 minutes.

**If the worker dies:** the whole run is one transaction, so a crash before an action, during it, or after it succeeded but before the step counter moved all leave the same thing: that run's unsaved work is rolled back together (the task change, the log line, the counter), the execution stays QUEUED at the last saved step, and the redelivered or recovered job runs it again from there. Nothing is applied twice and nothing is lost.

**The five task actions (Phase 10, slice 5):** `task.set_status`, `task.set_priority`, `task.assign`, `task.add_label`, `task.add_comment`. Each one calls the same `TasksService` / `CommentsService` code that a person's edit uses (`applyUpdate`, `applyAssignees`, `applyLabels`), inside the run's transaction, so every business rule still applies: archived projects refuse writes, assignees must be organization members, labels must belong to the task's project. Before writing, the task is locked and checked against the workflow's organization, workspace and project scope. A rule refusal (an HTTP error below 500) is a permanent failure; anything else is treated as temporary and retried.

- **Who did it:** history rows carry `workflowId` and `workflowExecutionId` (no person); activity rows have no actor and `source: workflow` plus both ids in their metadata. A database trigger checks that a history row naming a run matches a real run of the same organization, workflow and task.
- **Comments:** a workflow comment has no author (`authorId` is NULL), `source = WORKFLOW`, the workflow and run ids, and a unique `automationKey` (`<executionId>:<step>`). The insert ignores a duplicate key, so a repeat never posts twice. Database checks keep the author and marker fields consistent and unchangeable. No fake system users exist.
- **Only real changes count:** an action that finds the value already set writes no history or activity, emits no event and sends no refresh hint. Status and assignment changes emit the usual events one chain level deeper (so loops stop at the depth and repeat rules); priority, labels and comments emit none.
- **Real time:** after the run commits, one `OrgChangeRelay` hint is sent per task that really changed. It is best-effort; a relay failure never fails the run.

**The workflow API (Phase 10, slice 6)**, under `/organizations/:orgId/workflows`:

| Call                                                                                                                                                                                              | Who                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `GET /` (list, newest first, `limit` 1–100, `after` cursor, filters), `GET /:id`, `GET /:id/executions` (`limit`, `before` cursor, `status`), `GET /:id/executions/:executionId` (with step logs) | every member of the organization (`content:read`) |
| `POST /`, `PATCH /:id`, `POST /:id/enable`, `/disable`, `/archive`, `POST /dry-run`, `POST /:id/executions/:executionId/retry`                                                                    | `workflow:manage` (Owner, Admin)                  |

Other organizations get 404 on every route. Bodies are validated with the shared Zod schemas; invalid ids inside a definition (a person outside the organization, a label of another project, an unattached repository) come back as 400 with `details: [{path, message}]`.

- **Create/update:** new workflows start switched off. The scope (workspace/project) is fixed. The `version` goes up only when the trigger, conditions or actions really change. The definition is checked whenever it changes and whenever the workflow is switched on. Every change writes an audit entry (`workflow.created/updated/enabled/disabled/archived`, `workflow.execution_retried`).
- **Archive, never delete:** archiving switches the workflow off for good (`archivedAt`). It can no longer be edited, enabled or restored (a database trigger enforces this too), the engine never matches it, and a run already queued for it is SKIPPED. Executions and logs stay readable.
- **Dry run:** takes a saved workflow or a whole definition plus an optional task and sample change. It validates the definition and ids, checks scope, trigger and each condition against the task as it is now, and lists what each action would do. It only reads: no execution, log, outbox message, audit entry or task change is written, and no action handler is called. Problems in the definition are returned in the result (outcome `invalid`), not as a request error.
- **Manual retry:** only a FAILED run, only by a manager. Under a row lock it re-checks the workflow (exists, not archived, switched on), the run's saved definition and event, the project (exists, not archived, inside the workflow's scope) and the task. It then sets the run back to QUEUED at the failed step and stores one `workflow.execution.run` message. Two simultaneous clicks queue it once. Finished steps are never run again; the run keeps using the definition it started with.

**The Automations screens (Phase 10, slice 7):** the frontend only collects choices and shows results; every rule lives in the shared Zod schemas and the server. The builder validates with `createWorkflowSchema` (so messages match the server) and shows server `details` (`path` + `message`) under the matching step. Change buttons are shown only with `workflow:manage` (a convenience: the server checks again), and an archived workflow is always read-only. Dry-run output is worded as "would" and never as a result. Run details show the definition saved with the run and one state per step (succeeded, failed, skipped, pending, not run); Retry appears only when the run is FAILED, the server says `retryable`, and the person can manage workflows, and it asks first. Nothing sensitive is shown: runs expose ids and short facts only.

**The pull-request-merged trigger (Phase 10, slice 8).**

```
GitHub webhook ─► signature, repository, duplicate delivery checks (Phase 9, unchanged)
   ─► github_events + outbox "github.event.received" ─► worker ─► GitHubEventHandler (one transaction)
        lock event ─► lock per pull request (advisory) ─► link tasks (title + branch, repository's workspace only)
        ─► firstMerge? ─► history/completion (Phase 9) ─► outbox "github.pull_request.merged" per task
   ─► WorkflowEngine (same path as task events) ─► execution ─► WorkflowRunner ─► actions
```

The event holds ids only (`repositoryId`, `pullRequestNumber`, task, project, workspace) with the actor "system / github". No title, description, branch, address or secret reaches the outbox, the execution context or any log. The dedupe key is `repository + number + task`, so a re-sent message is stored once. Unmerged, reopened and edited events and other event types never reach this point. A workflow runs only if it is enabled, not archived, in the same organization and workspace (and project, if scoped), and optionally for one attached repository. An action failure uses the normal retry rules and, if it ends, a manual retry.

## 7. GitHub integration flow (built in Phase 9, see ADR-030)

```
Browser ── connect ──► API ── redirect ──► GitHub (person approves)
                         ▲                       │
                         └──── /github/callback ◄┘   (state + same person checked, token stored encrypted)

GitHub ── POST /webhooks/github/:repositoryId ──► API
          1. repository found   2. HMAC checked on the raw bytes   3. content read
          4. ONE transaction: github_events row + outbox_events row      ──► 202

Worker (separate process, same code base)
   dispatcher ── FOR UPDATE SKIP LOCKED ──► BullMQ job (id = outbox id) ──► worker
   worker ── handler registry ──► GitHubEventHandler (one transaction):
        lock event → read task keys from title + branch → link tasks of the repository's workspace
        → first "merged" event + project opt-in → TasksService.completeAsSystem
        → first "merged" event → workflow event (github.pull_request.merged), same transaction
   after commit ── Redis note ──► API ── Socket.IO "something changed" ──► browsers
```

Everything that touches GitHub goes through one class (`GitHubClient`): fixed time limits, no redirects followed, names checked before they are placed in addresses, tokens only in the `Authorization` header, error messages that never copy GitHub's answers. The token is decrypted only inside `GitHubService`, only to call GitHub.

**Background processing is generic.** `apps/api/src/queue/` holds the outbox, dispatcher, worker and handler registry; GitHub is the first user. Phase 10 (workflow automation) registers its own handlers with `OutboxHandlerRegistry` and writes its own outbox rows with `OutboxService.add(tx, …)`. Delivery is at least once, so handlers must be safe to run twice. The worker is started with `npm run dev:worker` (development) or `npm run start:worker -w @worksync/api` (built); it needs `REDIS_URL`.

**Notification hints (Phase 11, slice 2).** `notify` (inside the change's transaction) → commit → `announce` → `OrgChangeRelay.publishNotification` → (API process: Socket.IO directly; worker process: Redis channel `<prefix>:realtime:notification`, forwarded by the API) → room `user:<recipientId>` → event `notification:created` `{organizationId, notificationId}`. Malformed or over-stuffed notes on the channel are dropped, and the recipient id is used only to pick the room.

**Notification triggers (Phase 11, slice 3).** `TaskEventsService.assigned` (same transaction as the assignment) and `WorkflowRunner.finish` (when a run ends FAILED) each add an outbox message (`notification.task_assigned`, `notification.workflow_failed`). The worker's `NotificationEventHandler` re-checks tenant, membership, role and preferences, saves the notification (dedupe key = message id), and after commit calls `announce`.

**Chat mention notifications (Phase 11, slice 4).** `MessagesService.send/edit` → outbox `notification.chat_mention` (ids only, in the message's transaction) → `NotificationEventHandler.chatMention` (checks mention, message, channel and organization membership still hold; key `chat_mention:<message>:<person>`) → `announce` after commit. Read access = organization member + message alive + still mentioned + `canSee` (channel rules).

**Notification screens (Phase 11, slice 5).** `NotificationBell` (header) and `NotificationsPage` use the same `NotificationList`; React Query keys sit under `['orgs', orgId, 'notifications', ...]`, so the realtime provider's `notification:created` handler, the reconnect catch-up and organization switching all refresh them through the normal REST calls. Preferences live at `/o/<org>/settings/notifications`.

## 8. API conventions

- Base path `/api/v1`. JSON. Plural nouns: `/organizations/:orgId/projects`.
- Success: the resource, or `{ data, meta }` for lists. Pagination: cursor-based for messages, page/limit elsewhere.
- Errors: `{ statusCode, error, message, details? , requestId }`.
- All input validated by DTOs (class-validator or Zod). Unknown properties rejected.
- Swagger/OpenAPI generated at `/api/docs` (development only).

## 9. Frontend routing (React Router)

Public: `/`, `/login`, `/register`, `/forgot-password`.
**As built in Phase 4:** `/dashboard` (redirects), `/organizations/new`, `/invite/:token`, `/settings/profile`, and under `/o/:orgSlug/`: `dashboard`, the planned module pages, and `settings/{profile,organization,workspace,members}`. The list below is the full target.

Private (inside app shell): `/organizations/new`, `/o/:orgSlug/dashboard`, `/o/:orgSlug/my-tasks`, `/o/:orgSlug/projects`, `.../projects/:id` (overview, board, list, calendar tabs), `.../tasks/:id`, `/documents`, `/documents/:id`, `/messages` (channels + DMs), `/sprints`, `/automations` (list), `/automations/new`, `/automations/:id` (builder, read-only for non-managers or archived), `/automations/:id/history`, `/automations/:id/history/:executionId`, `/github`, `/analytics` (tabs Overview, Tasks, Sprints, Automations; filters in the address: `from`, `to`, `workspace`, `project`, `tab`), `/notifications`, `/settings/profile`, `/settings/organization`, `/settings/workspace`, `/settings/members`.
Server state via TanStack Query; small client state (current org/workspace, UI) via Zustand; forms via React Hook Form + Zod.

### 9b. Organization API (implemented in Phase 4)

All under `/api/v1`. "Perm" is the permission the route requires (checked by `MembershipGuard`; non-members always get 404).

| Method and path                                              | Perm / rule                                  |
| ------------------------------------------------------------ | -------------------------------------------- |
| `GET /organizations`, `POST /organizations`                  | logged in (list shows only my memberships)   |
| `GET /organizations/:orgId`                                  | any member                                   |
| `PATCH /organizations/:orgId`                                | `org:update` (Owner, Admin)                  |
| `DELETE /organizations/:orgId`                               | `org:delete` (Owner) + exact name + password |
| `POST /organizations/:orgId/transfer-ownership`              | `org:transfer-ownership` (Owner) + password  |
| `POST /organizations/:orgId/leave`                           | any member except Owner                      |
| `GET /organizations/:orgId/members`                          | any member                                   |
| `PATCH` / `DELETE /organizations/:orgId/members/:userId`     | `member:manage` + role hierarchy             |
| `GET/POST /organizations/:orgId/invitations`, `DELETE …/:id` | `member:manage` + role hierarchy             |
| `POST /invitations/preview`, `/accept`, `/reject`            | logged in + secret token + matching email    |
| `GET /organizations/:orgId/workspaces[/:id]`                 | any member                                   |
| `POST/PATCH/DELETE /organizations/:orgId/workspaces[/:id]`   | `workspace:manage` (Owner, Admin)            |

### 9c. Project and task API (implemented in Phase 5)

All under `/api/v1/organizations/:orgId`. Non-members get 404; every id is looked up together with the organization, so another tenant's id is "not found". Archived projects reject every change with 409.

| Method and path                                                                   | Perm / rule                                    |
| --------------------------------------------------------------------------------- | ---------------------------------------------- |
| `GET /stats`                                                                      | any member                                     |
| `GET /projects`, `GET /projects/:id`, `…/members`, `…/labels`, `…/activity`       | any member                                     |
| `POST /projects`, `PATCH /projects/:id`, `POST …/archive`, `…/unarchive`          | `project:manage` (Project Manager and above)   |
| `DELETE /projects/:id`                                                            | `project:manage`, archived, exact name         |
| `POST/DELETE …/members`, `POST/PATCH/DELETE …/labels`                             | `project:manage`                               |
| `GET /projects/:id/tasks`, `GET /tasks` (organization-wide), `GET /tasks/:id`     | any member (filters, search, sort, pagination) |
| `POST /projects/:id/tasks`, `PATCH /tasks/:id`, `POST /tasks/:id/move`            | `content:write` (everyone except Viewers)      |
| `PUT /tasks/:id/assignees`, `PUT …/labels`, `POST/DELETE …/dependencies`          | `content:write`                                |
| `DELETE /tasks/:id`                                                               | `content:write` + creator or `project:manage`  |
| `GET /tasks/:id/history`, `GET /tasks/:id/comments`                               | any member                                     |
| `POST /tasks/:id/comments`; `PATCH` own comment; `DELETE` own or `project:manage` | `content:write`                                |
| `POST /tasks/:id/attachments` (multipart field `file`)                            | `content:write`; 10 MB, 25 per task, 30/min    |
| `GET /tasks/:id/attachments/:attachmentId/download`                               | any member (also in archived projects)         |
| `DELETE /tasks/:id/attachments/:attachmentId`                                     | `content:write` + uploader or `project:manage` |

### 9d. Document API (Phase 6, sharing and comments added after Phase 7)

All under `/api/v1/organizations/:orgId/documents`. Non-members get 404; ids are looked up together with the organization. The CONTENT is edited through the collaboration server, not this API.

| Method and path                                       | Perm / rule                                                                                    |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /documents` (`workspaceId`, `projectId`, `q`)    | any member; restricted documents the caller cannot open are left out of the page and the total |
| `GET /documents/:id`, `…/versions`, `…/versions/:vid` | anyone who can open the document; otherwise 404                                                |
| `POST /documents`                                     | `content:write`; 409 in an archived project                                                    |
| `PATCH /documents/:id` (rename)                       | `content:write` + document level EDIT; 409 in an archived project                              |
| `DELETE /documents/:id` (soft delete)                 | EDIT level + (author or `project:manage`)                                                      |
| `PUT /documents/:id/restricted`                       | author or org Owner/Admin; 409 in an archived project                                          |
| `GET /documents/:id/grants`                           | author or org Owner/Admin                                                                      |
| `PUT /documents/:id/grants` (`userId`, `level`)       | author or org Owner/Admin; never above the person's role; 100 people at most                   |
| `DELETE /documents/:id/grants/:userId`                | author or org Owner/Admin                                                                      |
| `GET /documents/:id/comments`                         | anyone who can open the document                                                               |
| `POST /documents/:id/comments`                        | level COMMENT or EDIT; 30 per minute; 409 in an archived project                               |
| `PATCH /documents/:id/comments/:cid`                  | edit the text: its author; resolve/reopen: anyone who may comment                              |
| `DELETE /documents/:id/comments/:cid`                 | its author, or the author of the document, or an org Owner/Admin                               |

A document the caller may not open answers **404 on every one of these routes**, identical to a missing id (Viewers still get the usual 403 on write routes, because the role check runs first). The rule is ADR-028; the same function decides live editing access in the collaboration server.

### 9e. Chat API (Phase 7, built)

All under `/api/v1/organizations/:orgId`. Non-members of the organization get 404. Channel ids are always looked up together with the organization AND the caller's access: a private channel or direct message the caller is not part of answers **404, exactly like a missing id**. Rules in ADR-027.

| Method and path                                                      | Perm / rule                                                                          |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `GET /channels` (`scope=mine\|browse`)                               | any member; shows public channels, plus private ones and DMs they are in             |
| `POST /channels`                                                     | `content:write`; public or private; the creator becomes channel owner                |
| `GET /channels/:id`, `GET /channels/:id/members`                     | channel access (public: any member; private/DM: members only)                        |
| `PATCH /channels/:id`                                                | channel owner; org Owner/Admin for public channels                                   |
| `DELETE /channels/:id`                                               | channel owner; org Owner/Admin for public channels (audited); never a direct message |
| `POST /channels/:id/join`, `POST /channels/:id/leave`                | join: public only, `content:write`; leave: not a DM                                  |
| `POST /channels/:id/members`, `DELETE /channels/:id/members/:userId` | channel owner, private channels (public channels are joined by oneself)              |
| `POST /direct-messages` (`{ userId }`)                               | `content:write`; finds or creates the one DM with that person                        |
| `GET /channels/:id/messages` (`before`, `limit`, `parentId`)         | channel access; newest first, cursor pagination; `parentId` lists a thread           |
| `POST /channels/:id/messages` (`body`, `parentId?`, `mentions?`)     | `content:write` + channel member; 30 per minute                                      |
| `PATCH /channels/:id/messages/:messageId`                            | `content:write` + author                                                             |
| `DELETE /channels/:id/messages/:messageId`                           | author, channel owner, or org Owner/Admin in public channels                         |
| `POST /channels/:id/read`                                            | channel member; marks everything up to now as read                                   |

Attachments are stored in S3-compatible storage (`StorageService`); the database row holds only metadata and a generated key. Details and the security rules are in ADR-024.

### 9f. Sprint API (Phase 8, built; see ADR-029)

All routes are under `/organizations/:orgId/sprints`. Reading needs only membership; every write needs `sprint:manage` (Project Manager, Admin, Owner). Outsiders and other tenants get 404.

| Route                                                       | What it does                                                                                                                                       |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /` (`?workspaceId&status`) · `GET /:id`                | List / read sprints with live task counts and progress                                                                                             |
| `POST /` · `PATCH /:id` · `DELETE /:id`                     | Create, change (not when completed), delete (planned only; tasks are never deleted)                                                                |
| `POST /:id/start`                                           | Planned → active. One active sprint per workspace, enforced by the database, so two simultaneous starts give one 200 and one 409                   |
| `POST /:id/tasks` `{taskIds}` · `DELETE /:id/tasks/:taskId` | Plan: link/unlink tasks. Status is never changed. Same workspace only, no subtasks, no archived projects, one open sprint per task (409 otherwise) |

| `POST /:id/complete` `{carryOverTo}` | Active → completed in ONE transaction. The sprint row is locked, each task gets an outcome (finished = DONE; unfinished = CARRIED_OVER into the chosen planned sprint of the same workspace, or DROPPED back to the backlog when `carryOverTo` is null; cancelled = DROPPED), the frozen report is written, and history entries are added. Simultaneous completions: one 200, the rest 409 |
| `GET /:id/stats` | Live numbers for an open sprint (by status, points, overdue, days, burndown); for a completed sprint they come from the frozen report |
| `GET /:id/report` | The frozen report (409 until completed) |
| `GET /:id/history` | Append-only history, newest first |
| `GET /velocity` (`?workspaceId`) | Last 10 completed sprints, oldest first |

The burndown is rebuilt day by day from the sprint's add/remove history and the tasks' status history, so it stays correct when tasks are added, removed, reopened or cancelled mid-sprint. Days that have not happened yet only carry the ideal line.

Task API additions: `estimate` (0..100 story points, nullable) on create/update (changes go to task history), `sprint {id,name}` on every task summary, and the list filters `sprintId` (`none` = backlog) and `workspaceId`.

### 9g. GitHub API (Phase 9, built; see ADR-030)

Routes under `/organizations/:orgId/github` need membership; everything except reading the status needs `integration:manage` (Admin, Owner). Outsiders and other tenants get 404.

| Route                                              | What it does                                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /`                                            | Status for every member: `configured`, `connected`, GitHub login, attached repositories. Never any secret                                                          |
| `POST /connect`                                    | Saves a single-use state (10 minutes, one open attempt per person) and returns the GitHub address to send the browser to                                           |
| `DELETE /`                                         | Disconnect: removes webhooks on GitHub (best effort), revokes the grant, forgets the connection and its repositories. Task links stay                              |
| `GET /repositories/available?page=`                | Repositories the connected account administers (only those can get a webhook), marked if already attached                                                          |
| `POST /repositories` `{workspaceId, githubRepoId}` | Attach to one workspace of this organization: asks GitHub for the repository itself, creates its own webhook secret, installs the webhook. 409 if already attached |
| `DELETE /repositories/:repositoryId`               | Removes the webhook and the repository here                                                                                                                        |

Outside the organization prefix: `GET /github/callback` (login required; checks the state, the same person and the permission again, then redirects to Settings → Integrations with a fixed result code) and `POST /webhooks/github/:repositoryId` (public, signed, throttled; see section 7).

Related changes: `githubMergeCompletes` (boolean, default false) on projects (`PATCH` needs `project:manage`); `githubLinks` on the task detail; task history `actor` can be `null` ("System"); new activity types `task.pr_linked` and `task.pr_merged`.

### 9h. Analytics API and screen (Phase 12, built; see ADR-033)

All read-only, under `/organizations/:orgId/analytics`, for every member (`content:read`). Filters on every call: `workspaceId`, `projectId`, `from`, `to` (`YYYY-MM-DD`, UTC, at most 366 days, default last 30).

| Call             | Returns                                                                                                                                                                                                                                                                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /tasks`     | `summary` (total, open, completed, cancelled, overdue, completion rate), `byStatus`, `byPriority`, `workload` (open tasks per person, unassigned), `series` (created and completed per day), `cycle` (completed in range, average days)                                                                                                            |
| `GET /sprints`   | `counts` (total, planned, active, completed), `completed` (tasks and points planned vs completed, completion rate, average velocity in points and tasks, carried over, dropped; completed sprints only), `sprints` (one row each: dates, tasks and points planned vs completed, completion rate, carried over, dropped, scope change), `truncated` |
| `GET /workflows` | `summary` (total, `byStatus`, finished, success and failure rate, average duration and how many runs were measured), `workflows` (top 20 with their own counts and success rate), `truncated`, `series` (runs per day, every day present)                                                                                                          |

Snapshot numbers of `/tasks` (everything but `series` and `cycle`) ignore the date range. `/sprints` lists the sprints that overlap the range; `/workflows` counts runs created inside it. For sprints a project filter means that project's workspace and only its tasks.

### 9i. AI module and panels (Phase 13, built; see ADR-034)

`apps/api/src/ai`: `ai-provider.ts` (interface, `AI_PROVIDER` token, `AiProviderError` with four fixed codes), `anthropic.provider.ts` (the only real provider), `ai-config.ts`, `ai-facts.service.ts` (reads the records the person may see; fixed data surfaces per kind), `ai-prompts.ts` (template, `packFacts`, output cleaning, number check), `ai-risk.ts` (measured indicators, no model), `ai.service.ts` (limits, timeout, audit), `ai.controller.ts`, `ai.module.ts` (a key gives `AnthropicProvider`, no key gives `null`).

Under `/organizations/:orgId/ai`, all `content:read` plus membership; the two POSTs are throttled to 30 per minute per client on top of the per-user limits.

| Call              | Returns                                                                                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /status`     | `configured`, `provider` name, and the limits (never a key)                                                                                                                                                                                                       |
| `POST /summaries` | body `{kind: project\|sprint\|task, id}` gives `{text, generatedAt, usage}`. 503 not configured or provider busy, 504 timeout, 502 unusable answer, 429 limit, 404 not in this organization                                                                       |
| `POST /risks`     | body `{projectId}` gives `{level, indicators[], explanation}`. Indicators are always returned (HTTP 201); `explanation` is `{available: true, text}` or `{available: false, reason: not_configured\|timeout\|provider_error\|rate_limited_by_provider\|withheld}` |

Web: `apps/web/src/features/ai` (`AiSummaryPanel`, `AiRisksPanel`) on the project overview (both), the sprint page (summary) and the task sheet (small summary). Requests start only on a click; the answer is rendered as plain text.

## 10. Environments

Local: apps run on the host (`npm run dev`); Postgres, Redis, MinIO run in Docker Compose (`docker-compose.yml`).

Production (Phase 15, ADR-036, `docker-compose.prod.yml`, `infrastructure/docker/`): every app is a container built from one Dockerfile (targets `api`, `worker`, `collab`, `migrate`, `web`), one replica each. The **web** container (nginx) is the only published entrance: it serves the built website with gzip/Brotli and cache headers and proxies `/api/` (REST + Socket.IO) to the API and `/collab` (WebSocket) to the collaboration server; TLS is terminated by something in front of it. PostgreSQL, Redis and MinIO are reachable only from inside the Compose network. A one-shot `migrate` container applies the migrations before the services start.

**Backup and restore (Phase 16 M2, ADR-040).** An optional `backup` container (compose profile `backup`; the pinned PostgreSQL image plus Node; `apps/backup`) takes a daily `pg_dump` and a tar of the attachments bucket, encrypts both (AES-256-GCM, authenticated frames), checksums them in an HMAC-signed manifest, uploads them to an **offsite S3-compatible destination** (never this stack's own MinIO), reads them back, and writes the manifest last. `restore` verifies every file first, refuses a non-empty target, restores the database in one transaction and the files idempotently. It does not back up Redis or the stack's secrets. See `docs/SETUP_GUIDE.md` section 3f.

**Data retention (Phase 16 M3, ADR-041; steps S1, S2 and S4).** `apps/api/src/retention/`: the retention rules as pure functions, the settings, and a service that counts what it would prune (inside a read-only transaction, with the database's own clock), records `retention.run` audit entries (counts only), and, when the operator's switch `RETENTION_DELETE_ENABLED` is on and a deleting run is requested, removes `COMPLETED` outbox rows strictly older than 30 days in batches of at most 1,000 and at most 10,000 per run, after a `started` audit entry and with a backup/restore check before the run and between batches, and only while it holds the run lock: a PostgreSQL session-level advisory lock (`hashtextextended('worksync:retention-run', 0)`) on a dedicated connection that is outside the Prisma pool (`maintenance-lock.ts`), confirmed again before every batch, released in every case; it keeps two retention runs apart. What keeps a delete away from a backup is a different lock (step S4R): every batch takes the shared key (`hashtextextended('worksync:maintenance', 0)`) with `pg_try_advisory_xact_lock` as a statement of the very transaction that runs the DELETE, before it, and deletes nothing (the run stops, audited as `stopped`) if the key is taken. The backup tool takes the shared key (a session lock) for `pg_dump` and for `pg_restore` (on the target database) through a long-lived `psql` session, waiting a bounded time (`BACKUP_LOCK_WAIT_SECONDS`) and then failing; a lost lock kills the dump or restore. An unknown state (no connection, no answer) is never read as free. The one deleting statement lives alone in `outbox-prune.ts`. It has no route, no timer and no schedule, and the application does not call it. Later steps add the deletion of fully expired refresh-token families (S3) and a daily schedule (S4b).

Health endpoints: API `/api/v1/health` (alive) and `/api/v1/health/ready` (database); collaboration server `/health` (database); worker `:4002/health` (database, Redis, queue worker, recent dispatcher round); web `/healthz`. All services log one JSON object per line to stdout with a `service` field. `TRUST_PROXY` tells the API how many proxies to believe for the client address (rate limit, audit log).

```text
browser ──https──> TLS terminator ──http──> web (nginx :8080) ──/api/──> api (:4000)
                                                         └──/collab──> collab (:4001)
                         worker (:4002 health only)       api, worker, collab, migrate ──> postgres, redis, minio (internal network)
```
