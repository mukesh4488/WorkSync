#!/usr/bin/env bash
# Image hygiene gate: fails if a Node runtime image (api, worker, collab or migrate) contains
# development tooling, packages that belong to another part of the system, a package manager or a
# shell. The runtime images are distroless: they have no shell, so the check runs `node` itself.
#
#   infrastructure/docker/verify/check-runtime-image.sh worksync/api:dev worksync/collab:dev
#
# `migrate` is checked with --migrate: it keeps the whole Prisma CLI installation on purpose (the CLI,
# TypeScript and the website's libraries that the install brings along are tolerated there), but
# still must have no test or build tools, no package manager and no shell. The check also prints the
# size of node_modules for the record.
set -euo pipefail

migrate=0
if [ "${1:-}" = "--migrate" ]; then migrate=1; shift; fi

# Must never be in a runtime image: the test and build tools; and (except in `migrate`) the Prisma
# CLI and its tooling, the TypeScript compiler and the website's libraries.
FORBIDDEN='jest ts-jest @nestjs/cli @nestjs/testing eslint prettier vite webpack @playwright/test supertest'
[ "$migrate" = 1 ] || FORBIDDEN="$FORBIDDEN typescript react react-dom socket.io-client engine.io-client prisma @prisma/config @prisma/dev @prisma/engines @prisma/studio-core @prisma/fetch-engine effect"
# Programs that must not exist in a distroless runtime image.
FORBIDDEN_FILES='/bin/sh /bin/bash /usr/bin/bash /usr/bin/dash /usr/bin/apt /usr/bin/apt-get /usr/bin/dpkg /nodejs/bin/npm /nodejs/bin/npx /nodejs/bin/corepack /usr/local/lib/node_modules'

status=0
for image in "$@"; do
  result=$(docker run --rm --entrypoint /nodejs/bin/node "$image" -e '
    const fs = require("fs"), path = require("path");
    const [names, files] = process.argv.slice(1).map((s) => s.split(/\s+/).filter(Boolean));
    const found = names.filter((n) => fs.existsSync(path.join("/app/node_modules", n, "package.json")));
    for (const f of files) if (fs.existsSync(f)) found.push(f);
    const size = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((sum, e) => {
      const p = path.join(d, e.name);
      return sum + (e.isDirectory() ? size(p) : e.isFile() ? fs.statSync(p).size : 0);
    }, 0);
    console.log(Math.round(size("/app/node_modules") / 1048576) + "|" + found.join(" "));
  ' "$FORBIDDEN" "$FORBIDDEN_FILES")
  size=${result%%|*}
  found=${result#*|}
  if [ -n "$found" ]; then
    echo "FAIL $image: development tooling, package managers or a shell are present: $found"
    status=1
  else
    echo "ok   $image: no forbidden packages or programs (node_modules ${size} MB)"
  fi
done
exit $status
