# WorkSync — Implementation Status

_Last updated: 2026-12-02_

Rule: a feature moves to **Completed** only after it has been tested.

## Current phase

**Phase 3 — Frontend foundation: implemented and tested. Awaiting owner review.**

## Completed features (tested)

**Phase 0–1**

- Architecture docs; Git repo; npm-workspaces monorepo; TypeScript, ESLint, Prettier.
- Docker Compose: PostgreSQL 16 + Redis 7 healthy (verified `psql` and `redis-cli ping`).

**Phase 2 — backend**

- Prisma 7 schema + first migration `init_identity_tenancy`: `users`, `refresh_tokens`, `organizations`, `organization_members`, `invitations`, `workspaces`, `audit_logs`.
- `packages/shared`: enums, permission matrix, Zod auth schemas (used by both API and web), time-zone validation.
- NestJS 11 API: validated env config, structured logging, safe error filter, Helmet, CORS, health endpoints.
- Authentication (register, login, rotating refresh tokens with theft detection, logout, me); account (profile, change password, deactivate).
- Security: Argon2id, hashed refresh tokens, HttpOnly SameSite cookies, CSRF header + Origin check, rate limiting, audit log, private-by-default routes.
- Authorization: `MembershipGuard` + `@RequirePermission` with tenant isolation (proven with test routes; real org routes in Phase 4).

**Phase 3 — frontend**

- Vite 8 + React 19 + TypeScript + Tailwind 4 + shadcn/ui (Radix). Design tokens in `src/index.css` (cool neutrals, one indigo accent, Inter font, light theme).
- API client (`src/lib/api.ts`): cookies, CSRF header, automatic one-time session refresh and retry. Refresh is serialised across requests and across browser tabs (Web Locks), which removes the "two tabs log the user out" limitation.
- Auth: login, register (with live validation from the shared Zod schemas and server-error mapping), forgot-password (honest "coming later"), route guards (`RequireAuth`, `GuestOnly`), safe `?next=` redirect (open-redirect protection), sign out.
- App shell: responsive sidebar (drawer on mobile), top bar, user menu, breadcrumbs/page header, skip-to-content link.
- Screens: landing, dashboard (no fake data), settings → profile & account (edit profile, change password, deactivate account — all connected to the API), 404.
- Every sidebar item opens a real page: either implemented, or an explicit "Coming later" page naming the roadmap phase. Unavailable controls (organization switcher, search, notifications, help) are visibly disabled with a reason.
- `npm run dev` starts API and web together (web on http://localhost:5173, `/api` proxied to the API).

## In progress

Nothing.

## Pending

Phases 4–16 as listed in `PROJECT_ROADMAP.md`.

## Known bugs / limitations

- **Object storage (MinIO) disabled** — image removed from Docker Hub (ADR-013). Decide before Phase 5.
- **Forgot-password / email verification not implemented** — needs an email provider (Phase 11). The screen says so.
- **Rate limiter is in-memory** — move to Redis before multiple API instances (ADR-015).
- **No dark mode** — tokens are light-only; adding a dark palette is a later polish item.
- **Single JavaScript bundle (~750 kB, ~220 kB gzipped)** — acceptable now; route-level code splitting planned with the heavier screens (editor, charts).
- **Logged-out page loads log two expected 401s** in the browser console (the "am I signed in?" check and its refresh attempt). Harmless; could be removed later with a non-cookie "session hint".
- **Automatic token refresh was verified by unit tests only**, not live in a browser (access tokens last 15 minutes). A browser end-to-end test belongs to Phase 14 (Playwright).
- Routes are flat (`/dashboard`, `/projects`, …). Phase 4 moves them under `/o/:orgSlug/…` once organizations exist.
- **npm audit: 3 "high" findings** in `effect` (ReDoS), reachable only through the Prisma **CLI** config loader (dev tooling). Accepted; revisit when upgrading Prisma.
- No Swagger/OpenAPI docs yet (Phase 16).

## Tests (run 2026-12-02)

| Suite                              | Command            | Result                      |
| ---------------------------------- | ------------------ | --------------------------- |
| API unit (5 suites)                | `npm test`         | **20 passed**               |
| Web unit/component (3 files)       | `npm test`         | **19 passed**               |
| API end-to-end (3 suites, test DB) | `npm run test:e2e` | **38 passed**               |
| Lint, format, type-check           | `npm run lint` etc | pass (all three workspaces) |
| Production build (API + web)       | `npm run build`    | pass                        |
| Manual browser check               | real Chrome pane   | see below                   |

**Manual browser check (2026-12-02), all worked:** landing page; protected route redirects to login with `?next=`; register with live validation; session survives full page reload; edit profile (saved, toast, top bar updates); sign out; wrong password shows an error banner; correct login; "coming later" page; mobile layout and navigation drawer.

**Bugs found by the browser check and fixed:** (1) valid time zone `Asia/Kolkata` rejected because Chrome lists the alias `Asia/Calcutta` — now validated with `Intl` on both client and server (+ API test); (2) brief render error while signing out — user now provided via context inside `RequireAuth` (+ regression test); (3) clipped organization tile and a stray tooltip when opening the mobile drawer.

## Next development task

Phase 4 — Organizations and workspaces: create/edit/delete organization, members, invitations, roles, workspaces, tenant-isolation tests, and the matching screens (organization switcher, members & roles, settings).
