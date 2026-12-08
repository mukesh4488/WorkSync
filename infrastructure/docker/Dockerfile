# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# Production images for WorkSync. One file, one build context (the repository root), seven targets:
#
#   api      the REST + Socket.IO server           node apps/api/dist/main.js
#   worker   the background worker (same build)    node apps/api/dist/worker.js
#   collab   the live-document server              node apps/collaboration/dist/main.js
#   migrate  one-shot database migration job       prisma migrate deploy
#   postgres the database server (official image + security fixes, ADR-040)
#   backup   encrypted offsite backup and restore  node apps/backup/dist/cli.js (ADR-040)
#   web      the website: nginx serving the Vite build and proxying /api and /collab
#
# Every runtime image runs as an unprivileged user and holds no secrets (all settings arrive as
# environment variables when the container starts). The Node images (api, worker, collab, migrate)
# run on a distroless base: no shell, no package manager, no apt or dpkg tools (ADR-039). Their
# dependencies are installed with `npm ci --omit=dev` and then pruned (prune-node-modules.mjs): npm
# still installs the Prisma CLI, TypeScript and the website's React and Socket.IO client there
# (optional peer dependencies and another workspace's packages), none of which runs in those
# images, and the build fails if one is left. The migrate image installs the Prisma CLI on purpose.
#
#   docker build -f infrastructure/docker/Dockerfile --target api -t worksync/api .
#
# Base images (and the BuildKit Dockerfile frontend on line 1) are pinned by digest so every build starts from the same bytes. To update one,
# pull the tag, read its digest (`docker image inspect <tag> --format '{{index .RepoDigests 0}}'`)
# and replace the value below.
# Build stages only (nothing from these images is shipped except the compiled files and node_modules):
ARG NODE_SLIM=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
# The Prisma CLI's install step detects OpenSSL (for its schema engine), which the slim image lacks.
ARG NODE_FULL=node:22-bookworm@sha256:452a97b71465cc1dfb61eddf8e5f3b6f156bab7de21f37d25d8a61eaccc24844
# What the Node services (api, worker, collab and the migration job) run on: Google's distroless Node 22
# image on Debian 13 (the same Node version as the build stages; no shell, no package manager, no
# apt or dpkg tools; glibc, libstdc++, OpenSSL, CA certificates and the node binary).
ARG NODE_DISTROLESS=gcr.io/distroless/nodejs22-debian13@sha256:1a4f58226876001beb4167cae60dd69cc8b0517d75f5459ca2072269f54fd3b2
# The backup tool needs PostgreSQL's own pg_dump / pg_restore / psql, so its image is the SAME pinned
# PostgreSQL image the database service runs (docker-compose.prod.yml; keep the two digests equal) plus
# the Node binary copied from the pinned Node Alpine image (same Node version as the other images).
ARG POSTGRES_ALPINE=postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d
ARG NODE_ALPINE=node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694
ARG UBUNTU=ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

# ---- build: install everything, compile every workspace -------------------------------------
# Optional build-time CA certificate (used by every `npm ci` and by the `web` stage's apt-get):
# some build networks re-sign HTTPS traffic and pass their certificate with
# `--secret id=cabundle,src=<file>`. Without it nothing changes. It is only mounted for the one
# command that needs it and is never stored in a layer.
FROM ${NODE_SLIM} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/collaboration/package.json apps/collaboration/
COPY apps/worker/package.json apps/worker/
COPY apps/backup/package.json apps/backup/
COPY packages/database/package.json packages/database/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=secret,id=cabundle,required=false \
    --mount=type=cache,target=/root/.npm \
    if [ -s /run/secrets/cabundle ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/cabundle SSL_CERT_FILE=/run/secrets/cabundle; fi; \
    npm ci
COPY tsconfig.json ./
COPY apps apps
COPY packages packages
# The website must be built in production mode (a development build is more than 1 MB larger).
RUN NODE_ENV=production npm run build

# ---- prod-deps: only the packages the Node services need at run time ------------------------
FROM ${NODE_SLIM} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/collaboration/package.json apps/collaboration/
COPY apps/worker/package.json apps/worker/
COPY apps/backup/package.json apps/backup/
COPY packages/database/package.json packages/database/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=secret,id=cabundle,required=false \
    --mount=type=cache,target=/root/.npm \
    if [ -s /run/secrets/cabundle ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/cabundle SSL_CERT_FILE=/run/secrets/cabundle; fi; \
    npm ci --omit=dev --include-workspace-root=false \
        --workspace=@worksync/api --workspace=@worksync/collaboration
# Delete what npm installed but the api, worker and collab do not use (see the script's header).
COPY infrastructure/docker/prune-node-modules.mjs /tmp/prune-node-modules.mjs
RUN node /tmp/prune-node-modules.mjs /app apps/api apps/collaboration && rm /tmp/prune-node-modules.mjs

# ---- node-runtime: what api, worker and collab share ----------------------------------------
FROM ${NODE_DISTROLESS} AS node-runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/package.json ./package.json
COPY --from=build --chown=root:root /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=build --chown=root:root /app/packages/shared/dist ./packages/shared/dist
COPY --from=build --chown=root:root /app/packages/database/package.json ./packages/database/package.json
COPY --from=build --chown=root:root /app/packages/database/dist ./packages/database/dist
# Files are owned by root and only readable by the unprivileged user (the distroless "nonroot" user,
# 65532): the code cannot be changed from inside the container. The image's entrypoint is the node
# binary (/nodejs/bin/node), so CMD below lists only the script; there is no shell and no npm.
USER 65532:65532

# ---- api ------------------------------------------------------------------------------------
FROM node-runtime AS api
COPY --from=build --chown=root:root /app/apps/api/package.json ./apps/api/package.json
COPY --from=build --chown=root:root /app/apps/api/dist ./apps/api/dist
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
    CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:4000/api/v1/health/ready',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["apps/api/dist/main.js"]

# ---- worker (the same build as the api, started without a web server) -----------------------
FROM api AS worker
EXPOSE 4002
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
    CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:4002/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["apps/api/dist/worker.js"]

# ---- collab ---------------------------------------------------------------------------------
FROM node-runtime AS collab
COPY --from=build --chown=root:root /app/apps/collaboration/package.json ./apps/collaboration/package.json
COPY --from=build --chown=root:root /app/apps/collaboration/dist ./apps/collaboration/dist
EXPOSE 4001
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
    CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:4001/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["apps/collaboration/dist/main.js"]

# ---- migrate: applies the database migrations and exits -------------------------------------
FROM ${NODE_FULL} AS migrate-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/collaboration/package.json apps/collaboration/
COPY apps/worker/package.json apps/worker/
COPY apps/backup/package.json apps/backup/
COPY packages/database/package.json packages/database/
COPY packages/shared/package.json packages/shared/
# The Prisma CLI is a development dependency of the database package, so it is installed here on
# purpose (only for this workspace).
RUN --mount=type=secret,id=cabundle,required=false \
    --mount=type=cache,target=/root/.npm \
    if [ -s /run/secrets/cabundle ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/cabundle SSL_CERT_FILE=/run/secrets/cabundle; fi; \
    npm ci --include-workspace-root=false --workspace=@worksync/database

FROM ${NODE_DISTROLESS} AS migrate
ENV NODE_ENV=production
WORKDIR /app
COPY --from=migrate-deps /app/node_modules ./node_modules
COPY packages/database/package.json packages/database/prisma.config.ts ./packages/database/
COPY packages/database/prisma ./packages/database/prisma
WORKDIR /app/packages/database
USER 65532:65532
# DATABASE_URL arrives as an environment variable. `migrate deploy` applies only the migrations
# that are missing, so running it again changes nothing. (The entrypoint is the node binary.)
CMD ["/app/node_modules/prisma/build/index.js", "migrate", "deploy"]

# ---- backup: encrypted, checksummed offsite backups and verified restores (ADR-040) --------
# Dependencies: only what apps/backup needs (the AWS S3 client), installed and pruned like the others.
FROM ${NODE_SLIM} AS backup-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/collaboration/package.json apps/collaboration/
COPY apps/worker/package.json apps/worker/
COPY apps/backup/package.json apps/backup/
COPY packages/database/package.json packages/database/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=secret,id=cabundle,required=false \
    --mount=type=cache,target=/root/.npm \
    if [ -s /run/secrets/cabundle ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/cabundle SSL_CERT_FILE=/run/secrets/cabundle; fi; \
    npm ci --omit=dev --include-workspace-root=false --workspace=@worksync/backup
COPY infrastructure/docker/prune-node-modules.mjs /tmp/prune-node-modules.mjs
RUN node /tmp/prune-node-modules.mjs /app apps/backup && rm /tmp/prune-node-modules.mjs

FROM ${NODE_ALPINE} AS node-alpine

# ---- postgres-base: the pinned official PostgreSQL image plus operating-system security fixes ---
# Base of the `postgres` target (the database server) and of `backup` (its client tools), so the server
# and `pg_dump` / `pg_restore` are always the same build. Same PostgreSQL 16 major version.
# Security updates that are newer than the pinned PostgreSQL image (the newest digest of its tag still
# carries the older packages): busybox (CVE-2026-140044), OpenSSL (CVE-2026-107494, CVE-2026-124709) and
# libxml2 (CVE-2026-11979, CVE-2026-86138 to 86140, 86142 to 86144). The constraints are FLOORS, not pins:
# the build fails if the repository cannot supply at least these versions, and newer ones are accepted,
# so the result does not depend on a package that Alpine later withdraws. Only these six packages are
# touched, from the same Alpine release as the base (same ABI). Once the pinned base digest already holds
# these versions the step changes nothing and can be deleted. Same optional CA and proxy handling as the
# other stages; neither is stored in a layer.
FROM ${POSTGRES_ALPINE} AS postgres-base
RUN --mount=type=secret,id=cabundle,required=false \
    set -eu; \
    if [ -s /run/secrets/cabundle ]; then \
        export SSL_CERT_FILE=/run/secrets/cabundle; \
        if [ -n "${HTTPS_PROXY:-}" ]; then export https_proxy="$HTTPS_PROXY"; fi; \
    fi; \
    apk add --no-cache \
        'busybox>=1.37.0-r32' 'busybox-binsh>=1.37.0-r32' 'ssl_client>=1.37.0-r32' \
        'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' 'libxml2>=2.13.9-r5'

# ---- postgres: the database server (ADR-040) -----------------------------------------------
# postgres-base with ONE further change. The official image's entrypoint drops from root to the
# `postgres` user with `gosu`, a Go program whose standard library (Go 1.24.6) carries 26 scanner
# findings at high or critical severity (not reachable: it only calls `setuid` and `exec` at start-up).
# It is replaced by Alpine's own `su-exec`, a small C program with the same command line and the same
# behaviour (it changes user and group, then `exec`s the command, so PostgreSQL stays process 1 and
# receives the stop signals itself); the entrypoint's `gosu postgres ...` works unchanged. The Go
# binary is deleted in one layer and the links created in the next: the scanner reads layers one by
# one and would otherwise still find the old file. Everything else (entrypoint, data directory, user,
# ports, PostgreSQL 16 itself) is the official image's. Same optional CA and proxy handling as above.
FROM postgres-base AS postgres
RUN --mount=type=secret,id=cabundle,required=false \
    set -eu; \
    if [ -s /run/secrets/cabundle ]; then \
        export SSL_CERT_FILE=/run/secrets/cabundle; \
        if [ -n "${HTTPS_PROXY:-}" ]; then export https_proxy="$HTTPS_PROXY"; fi; \
    fi; \
    apk add --no-cache 'su-exec>=0.3-r0'; \
    rm /usr/local/bin/gosu /usr/local/bin/su-exec
RUN ln -s /sbin/su-exec /usr/local/bin/gosu && ln -s /sbin/su-exec /usr/local/bin/su-exec

# ---- backup: the patched PostgreSQL image reduced to its client tools, plus node ------------
FROM postgres-base AS backup
ENV NODE_ENV=production
# The PostgreSQL image also holds a database server and its helper programs (gosu, a Go
# program with its own library findings). This job needs only the three client tools and node:
# everything else in /usr/local/bin is deleted, so none of it can be run or reported.
RUN find /usr/local/bin -mindepth 1 \( -type f -o -type l \) \
        ! -name pg_dump ! -name pg_restore ! -name psql -delete
COPY --from=node-alpine /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=backup-deps --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/apps/backup/package.json ./apps/backup/package.json
COPY --from=build --chown=root:root /app/apps/backup/dist ./apps/backup/dist
# The PostgreSQL image's own entrypoint and stop signal are for a database server, not for this tool.
# The unprivileged user is not in the image's user list; a numeric id is all the tools need.
USER 65532:65532
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "/app/apps/backup/dist/cli.js"]
CMD ["daemon"]
HEALTHCHECK --interval=60s --timeout=10s --start-period=60s --retries=3 \
    CMD ["node", "/app/apps/backup/dist/cli.js", "health"]

# ---- web: nginx with Brotli + gzip, the website, and the reverse proxy ----------------------
FROM ${UBUNTU} AS web
# Ubuntu's own nginx comes with matching Brotli modules (the official nginx image has none).
# (apt downloads as an unprivileged user, so the optional CA file must be world-readable here.)
RUN --mount=type=secret,id=cabundle,required=false,mode=0444 \
    set -eu; \
    APT_OPTS="-o Acquire::Retries=3"; \
    if [ -s /run/secrets/cabundle ]; then \
        sed -i 's#http://#https://#g' /etc/apt/sources.list.d/ubuntu.sources; \
        APT_OPTS="$APT_OPTS -o Acquire::https::CaInfo=/run/secrets/cabundle"; \
        if [ -n "${HTTPS_PROXY:-}" ]; then APT_OPTS="$APT_OPTS -o Acquire::https::Proxy=$HTTPS_PROXY"; fi; \
    fi; \
    apt-get $APT_OPTS update; \
    DEBIAN_FRONTEND=noninteractive apt-get $APT_OPTS install -y --no-install-recommends \
        nginx libnginx-mod-http-brotli-filter libnginx-mod-http-brotli-static; \
    rm -rf /var/lib/apt/lists/* /etc/nginx/sites-enabled /etc/nginx/conf.d /etc/nginx/modules-enabled /var/www/html
COPY infrastructure/docker/nginx/nginx.conf /etc/nginx/nginx.conf
COPY infrastructure/docker/nginx/security-headers.conf /etc/nginx/worksync-security-headers.conf
COPY --from=build --chown=root:root /app/apps/web/dist /usr/share/worksync/web
# nginx runs as www-data, listens on 8080 (no privileges needed), keeps its temporary files in /tmp
# and logs to the container's output.
USER www-data
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
    CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET /healthz HTTP/1.0\\r\\n\\r\\n' >&3 && read -r line <&3 && [[ \"$line\" == *' 200 '* ]]"]
CMD ["nginx", "-g", "daemon off;"]
