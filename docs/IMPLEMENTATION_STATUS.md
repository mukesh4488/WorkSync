# WorkSync — Implementation Status

_Last updated: 2026-12-02_

Rule: a feature moves to **Completed** only after it has been tested.

## Current phase

**Phase 4 — Organizations and workspaces: implemented and tested. Awaiting owner review.**

## Completed features (tested)

**Phase 0–1** — architecture docs, Git, monorepo, tooling, Docker (PostgreSQL + Redis).

**Phase 2 — backend foundation** — Prisma schema + first migration, NestJS API, authentication (rotating refresh tokens with theft detection, Argon2id, HttpOnly cookies, CSRF, rate limiting), account management, audit log, `MembershipGuard` tenant isolation.

**Phase 3 — frontend foundation** — Vite/React/Tailwind/shadcn app shell, auth screens, route guards, tab-safe session refresh, profile and security settings.

**Phase 4 — organizations and workspaces**

_Backend (no new migration needed; Phase 2 tables were sufficient):_

- Organizations: create (creator becomes Owner, default "General" workspace), list mine, details with counts, rename (Owner/Admin), delete (Owner only; must retype the exact name and re-enter the password; cascades to members, invitations, workspaces; audit row survives), transfer ownership (Owner only, password required, atomic), leave (not Owner).
- Members: list, change role, remove — governed by a **role hierarchy**: you can only manage people ranked below you and only grant roles below your own, so an Admin cannot create Admins, demote the Owner or touch another Admin. `OWNER` is never assignable except by transfer.
- Invitations: Owner/Admin create (7-day expiry, one live invitation per email), list pending, revoke. The invitee previews, accepts or declines using a **secret link**; only the SHA-256 hash is stored, the secret is shown once, it is single-use (race-safe) and the accepting account's email must match the invited email.
- Workspaces: list, get, create, rename/describe, delete (never the last one). Always filtered by organization.
- Safeguards: account deactivation is blocked while the user still owns an organization.
- Every organization route is guarded by `MembershipGuard` + a required permission; outsiders always get 404 (the organization appears not to exist).

_Frontend:_

- First login → "create your organization" onboarding; `/dashboard` redirects to the last-used organization.
- Routes moved under `/o/:orgSlug/…`; an unknown or foreign address shows "Organization not found".
- Real organization switcher and workspace switcher in the sidebar (selection remembered, cleared on sign-out).
- Organization dashboard (real member/workspace counts), Settings → Organization (edit, transfer, leave, delete dialogs), Workspaces (create, rename, delete, switch), Members & roles (role changes, removal, invitations, copy-link box), invitation acceptance page.
- An invitation link survives the login/register detour (`?next=` preserved).
- Buttons the user's role cannot use are hidden (convenience only; the server enforces everything).

## In progress

Nothing.

## Pending

Phases 5–16 as listed in `PROJECT_ROADMAP.md`.

## Known bugs / limitations

- **Invitation links must be shared by hand** — email delivery does not exist yet (Phase 11). Because email addresses are **not verified**, the secret link is what proves the right person is joining, and the account email must also match.
- **Registration does not verify email ownership** (Phase 11 will add email verification and password reset).
- **Object storage:** the upstream MinIO image was removed from Docker Hub; WorkSync now uses Chainguard's build, pinned by digest (ADR-013, resolved). Verified with an S3 round trip. The application-side storage code and bucket creation arrive with attachments (Phase 5). License is AGPLv3 (see ADR-013).
- **Rate limiter is in-memory** — move to Redis before running several API instances (ADR-015).
- **Organization slug cannot be changed** after creation (deliberate: URLs stay stable).
- **No "pending invitations for me" list** — you need the link (deliberate, see ADR-018).
- **Settings → Profile exists in two places** (`/settings/profile` for users without an organization, and inside each organization). Same screen.
- **No dark mode**; **single ~790 kB JS bundle** (code splitting planned with heavier screens).
- **Logged-out page loads log two expected 401s** in the browser console.
- **Automatic token refresh verified by unit tests only** (not live); Playwright test planned in Phase 14.
- **npm audit: 3 "high" findings** in `effect` (ReDoS), reachable only via the Prisma **CLI** config loader (dev tooling). Accepted; revisit when upgrading Prisma.
- No Swagger/OpenAPI docs yet (Phase 16).

## Tests (run 2026-12-02)

| Suite                              | Command            | Result                      |
| ---------------------------------- | ------------------ | --------------------------- |
| API unit (7 suites)                | `npm test`         | **31 passed**               |
| Web unit/component (6 files)       | `npm test`         | **29 passed**               |
| API end-to-end (4 suites, test DB) | `npm run test:e2e` | **98 passed**               |
| Lint, format, type-check, build    | `npm run lint` etc | pass (all three workspaces) |

**Phase 4 end-to-end coverage (60 tests):** create/list/details; slug uniqueness and safety; **16 cross-tenant probes** (an outsider gets 404 on every organization endpoint, and data stays untouched); rename permissions and protected fields; deletion safeguards (Owner-only, exact name, password, cascade, audit); ownership transfer; leaving; deactivation block; member listing without secrets; role-escalation attempts by Admins; removal rules; invitation lifecycle (hash-only storage, role limits, duplicates, accept once, wrong account, expired/unknown/malformed tokens, decline, revoke, cross-organization revoke by id, 3 simultaneous accepts → exactly one wins); workspaces (permissions, unique addresses, last-workspace rule, cross-organization workspace ids).

**Test strength check:** I deliberately removed the organization filter from the workspace lookup; the isolation test failed (200 instead of 404). The code was restored and the test passes.

**Manual browser check (2026-12-02), all worked:** onboarding → create organization; invite by email → copy link; open link logged out → register (link preserved) → accept → Member view without admin controls; used link now shows "Invitation not available"; foreign organization address shows "not found"; direct API probes as a Member returned 403/403/404; Owner changed the role through the UI; create/switch workspace (persisted across reload); delete dialog refused a wrong name, then deleted the organization (redirect to onboarding, database empty, audit trail intact).

**Defects found by the browser check and fixed:** duplicated page headers inside Settings sub-pages (now a single header with a section heading). (Earlier phases: shadcn CLI again added a stray `cn` package — removed; see ADR-017.)

## Next development task

Phase 5 — Projects and tasks: project and task APIs, assignees, labels, comments, dependencies, Kanban/list/calendar views, search and filters. Object storage is ready for task attachments (ADR-013 resolved).
