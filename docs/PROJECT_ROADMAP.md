# WorkSync — Project Roadmap

Priority order (never sacrifice the higher for the lower):
1 Architecture · 2 Secure backend · 3 Auth & permissions · 4 Real-time collaboration · 5 Workflow automation · 6 Projects/tasks · 7 GitHub · 8 Professional frontend · 9 Notifications & analytics · 10 AI

Working rule: every phase ends with something runnable, tests, and an updated `IMPLEMENTATION_STATUS.md`. A feature is "done" only when tested.
Size: S small · M medium · L large · XL very large.

| Phase | Goal                        | Key deliverables                                                                                                                        | Exit check                               | Size |
| ----- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ---- |
| 0     | Requirements & architecture | 6 docs, decisions                                                                                                                       | Owner approves                           | S    |
| 1     | Dev environment             | Git, monorepo, lint/format, Docker Compose (Postgres, Redis, MinIO), `.env.example`, scripts                                            | `npm run dev` starts; DB reachable       | S    |
| 2     | Backend foundation          | NestJS, Prisma, identity+tenancy migration, validation, error filter, logging, auth (register/login/refresh/logout), guards, rate limit | Auth e2e tests pass                      | L    |
| 3     | Frontend foundation         | Vite, Tailwind, shadcn/ui, router, app shell (sidebar/topbar), auth screens wired to API                                                | Register→login→protected page works      | L    |
| 4     | Orgs & workspaces           | Orgs, members, invitations, roles, workspaces, tenant isolation tests, UI                                                               | Cross-tenant tests pass                  | L    |
| 5     | Projects & tasks            | Projects, tasks, assignees, labels, comments, dependencies, Kanban/list/calendar, search/filter                                         | Full task flow tested                    | XL   |
| 6     | Real-time collaboration     | Socket.IO, presence, Hocuspocus + Yjs + Tiptap, doc permissions, history, reconnect                                                     | Two browsers edit simultaneously         | XL   |
| 7     | Team communication          | Channels, DMs, threads, typing, presence, history pagination, privacy tests                                                             | Private channel not visible to outsiders | L    |
| 8     | Sprints & resources         | Sprints, capacity, workload, progress                                                                                                   | Calculations verified against DB         | L    |
| 9     | GitHub                      | OAuth, repos, signed webhooks, PR↔task links, activity                                                                                  | Real repo event received                 | XL   |
| 10    | Workflow automation         | Outbox, BullMQ, triggers/conditions/actions, retries, logs, builder UI                                                                  | PR-merged scenario passes                | XL   |
| 11    | Notifications               | Center, unread count, preferences, real-time delivery                                                                                   | Delivery tested                          | M    |
| 12    | Analytics                   | Real-data queries, charts, filters                                                                                                      | Numbers match DB                         | M    |
| 13    | AI                          | Provider abstraction, summaries, risks, unavailable state                                                                               | Works configured and unconfigured        | M    |
| 14    | Testing & quality           | Unit, integration, e2e (Playwright), tenant, real-time, workflow, webhook tests; performance & responsive checks                        | Suite green                              | L    |
| 15    | Deployment                  | Production Docker, env config, migrations, health checks, logging                                                                       | Deployed app verified                    | L    |
| 16    | Final documentation         | README, ER diagram, API docs, screenshots, demo script, limitations                                                                     | Fresh clone runs                         | M    |

## Scope notes (kept in step with reality)

- **Phase 6** shipped live updates, presence, shared documents and version history. **Per-document permissions and document comments were deferred**, then completed right after Phase 7 (ADR-028).
- **Phase 7** delivers public and private channels, direct messages between two people, threads, typing indicators, online status, paginated history, unread counts and the privacy tests. **Not in Phase 7:** message file attachments, group conversations of more than two people in a direct message, searching message text, emoji reactions. Mentions are saved with the message; **sending notifications about them is Phase 11.**
- **Phase 8** delivers workspace-level sprints (one active per workspace), planning from a backlog, a sprint board, stats, burndown, completion with carry-over, frozen reports, history and velocity (ADR-029). **Capacity and workload were deliberately deferred** and can be scheduled later; the design is in `DATABASE_DESIGN.md`.
- **Phase 9** delivers GitHub OAuth, repository selection per workspace, signed and de-duplicated webhooks, pull request ↔ task links, an opt-in per-project "merged pull request completes the task" rule, and the reusable background plumbing (transactional outbox, BullMQ, worker process, retries) that Phase 10 builds on (ADR-030). **Not in Phase 9:** push/commit/branch events, GitHub Enterprise Server, mapping pull request authors to WorkSync users, notifications (Phase 11), cleanup job for old events. Real-GitHub verification needs your OAuth app and a public address; the exact steps are in `SETUP_GUIDE.md`.
- **Phase 10** delivers the workflow engine on the Phase 9 plumbing: workflows with triggers (task created, status changed, assigned, GitHub pull request merged), conditions and five safe task actions, retries and manual retry, execution history with step logs, a side-effect-free dry run, archive, the Automations screens, and the PR-merged scenario end to end (ADR-031). **Not in Phase 10:** schedules, outgoing webhooks, e-mail or chat actions, delete actions, branching, notifications about failed runs (Phase 11), pruning old runs.
- **Phase 11** delivers in-app notifications: task assigned, automation run failed (to the workflow's creator) and chat mentions; per-person, per-organization preferences; unread counts; live hints over the existing realtime connection; the bell, the notification center and the preferences page (ADR-032). **Not in Phase 11:** e-mail or push delivery (no provider exists), task-comment and document-comment mentions (no mention data; needs a data-model decision), digests, per-channel mute, pruning old notifications.
- **Phase 13** delivers AI behind a provider interface (Anthropic by default, replaceable), summaries of a project, sprint or task, project risks measured from real data with an optional AI explanation, an unconfigured mode, a content-free audit table, per-user and per-organization limits, and the panels (ADR-034). **Not in Phase 13:** streaming, free-form prompts, chat or document summaries, saved summaries.
- **Phase 14** delivers an in-process S3 test double (the 19 formerly failing storage tests now run), a route-inventory authorization suite built from the real registered routes, real cross-service chains, 17 browser journeys (Playwright, own stack and database), database-statement performance guards, responsive checks at three widths, a bundle-size guard and a three-round stability run (ADR-035). **Not in Phase 14:** verification against a real MinIO, real GitHub or the real Anthropic API; load testing with wall-clock targets; accessibility audits; cross-browser runs (Chromium only); visual regression. Findings that need a design decision are listed in `IMPLEMENTATION_STATUS.md`.
- **Phase 15 must include** (carried from the Phase 14 bundle finding; the website is one JavaScript file of about 1.8 MB, about 515 KiB gzipped): the production web server or CDN must (1) **compress text responses with gzip and Brotli** (JavaScript, CSS, HTML, JSON, SVG; the font files are already compressed); (2) serve the hashed files under `/assets/` with **long-lived immutable caching** (`Cache-Control: public, max-age=31536000, immutable`); (3) serve `index.html`, and the single-page fallback for page routes, with **`Cache-Control: no-cache`** (revalidated on every visit, so a new release is picked up at once); (4) never let that layer cache API responses. Acceptance: the response headers are checked on the deployed stack. Route-level lazy loading is not required and is done only if first-load time proves a problem.
- Phase numbers in every document follow this table.

## Risk-driven ordering notes

- Auth and tenant isolation come before any feature so every later module inherits them.
- Outbox/event plumbing is introduced lightly in Phase 5 (task events) so Phase 10 plugs in without rewrites.
- If time runs short, trim from the bottom of the priority list (AI, analytics polish) first.

## Final acceptance demo

See section 23 of the original specification (18-step demonstration). Each step maps to a phase above and is checked in Phase 14/16.
