# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# Production images for WorkSync. One file, one build context (the repository root), five targets:
#
#   api      the REST + Socket.IO server           node apps/api/dist/main.js
#   worker   the background worker (same build)    node apps/api/dist/worker.js
#   collab   the live-document server              node apps/collaboration/dist/main.js
#   migrate  one-shot database migration job       prisma migrate deploy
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
