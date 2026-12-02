# WorkSync — Implementation Status

_Last updated: 2026-12-02_

Rule: a feature moves to **Completed** only after it has been tested.

## Current phase

**Phase 2 — Backend foundation: implemented and tested. Awaiting owner review.**

## Completed features (tested)

**Phase 0–1**

- Architecture docs; Git repo; npm-workspaces monorepo; TypeScript, ESLint, Prettier.
- Docker Compose: PostgreSQL 16 + Redis 7 healthy (verified `psql` and `redis-cli ping`).

**Phase 2**

- Prisma 7 schema + first migration `init_identity_tenancy`: `users`, `refresh_tokens`, `organizations`, `organization_members`, `invitations`, `workspaces`, `audit_logs` (applied to dev DB).
- `packages/shared`: roles/status/priority enums, permission matrix, Zod auth schemas (reusable by the frontend).
- NestJS 11 API shell: validated environment config, structured JSON logging (credentials redacted, request ids), global error filter (safe, consistent shape), Helmet headers, CORS limited to the frontend origin, health endpoints (`/health`, `/health/ready`).
- Authentication: register, login, refresh (rotating tokens with reuse detection), logout, current user.
- Account: update profile, change password (revokes other sessions), deactivate account.
- Security: Argon2id hashing, hashed refresh tokens, HttpOnly + SameSite=Lax cookies (`Secure` in production), CSRF header + Origin check, rate limiting on auth routes, login timing/message equalisation, audit log of auth events, private-by-default routes.
- Authorization: `MembershipGuard` + `@RequirePermission` with tenant isolation (outsiders get 404, wrong role gets 403). Proven with throw-away test routes; real organization routes arrive in Phase 4.

## In progress

Nothing.

## Pending

Phases 3–16 as listed in `PROJECT_ROADMAP.md`.

## Known bugs / limitations

- **Object storage (MinIO) disabled** — image removed from Docker Hub. See `SETUP_GUIDE.md` 2b and `DECISIONS.md` ADR-013. Decide before Phase 5.
- **Forgot-password / email verification not implemented** — needs an email provider; scheduled with notifications (Phase 11). The Forgot-password screen will be marked "coming later" until then.
- **Rate limiter is in-memory** — correct for one API instance. Must move to Redis before running several instances (ADR-015).
- **Two browser tabs refreshing at the same instant** can trigger the reuse-detection safeguard and log the user out. The frontend (Phase 3) must serialise refresh calls.
- **npm audit: 3 "high" findings** in `effect` (ReDoS) reached only through the Prisma **CLI** config loader (dev tooling, not the running API). Accepted for now; npm's suggested "fix" downgrades Prisma and is not appropriate. Revisit when upgrading Prisma.
- No Swagger/OpenAPI docs yet (planned Phase 16).

## Tests (run 2026-12-02)

| Suite                      | Command            | Result                                                     |
| -------------------------- | ------------------ | ---------------------------------------------------------- |
| Unit (5 suites)            | `npm test`         | **20 passed**, 0 failed                                    |
| End-to-end (3 suites)      | `npm run test:e2e` | **37 passed**, 0 failed (uses separate `worksync_test` DB) |
| Lint / format / typecheck  | `npm run lint` etc | pass                                                       |
| Production build + startup | `npm run build`    | pass; real server registered a user and served `/auth/me`  |

E2E coverage: registration rules, hashing, cookie flags, duplicate emails, login error equality, forged / expired / `alg:none` tokens, CSRF, token rotation and theft detection, logout, profile mass-assignment protection, password change, deactivation, tenant isolation, role enforcement, rate limiting, security headers, error shape.

## Next development task

Phase 3 — Frontend foundation: Vite + React + Tailwind + shadcn/ui, routing, app shell (sidebar/top bar), login and register screens connected to this API.
