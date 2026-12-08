#!/usr/bin/env bash
# Real Redis restarts under the production Compose file (ADR-040). Brings up the whole production stack from
# the images built by `docker-compose.prod.yml` (tag $WORKSYNC_VERSION), drives it through its HTTP interface,
# and restarts the production `redis` service in three ways while the outbox holds work in known states:
#   B  `docker compose restart redis` (append-only file reloaded)       → which jobs survive?
#   C  Redis stopped, its data volume deleted, started again (data lost)  → recovery must restore the work
#   D  `docker compose kill -s KILL redis` right after the hand-over      → the last-second window of the AOF
# Completed work must not run again; notifications, GitHub events and workflow executions must not double.
# Needs docker; uses a throw-away project (wsm3rr) with its own volumes; removes it at the end.
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
W="${RR_DIR:-/tmp/worksync-rr}"
EV="${EVIDENCE_DIR:-$HERE/run}"
P=wsm3rr
export WORKSYNC_VERSION="${WORKSYNC_VERSION:-m3}" BUILD_CA_BUNDLE=/dev/null
WEB_PORT=8090
mkdir -p "$W" "$EV"; chmod 700 "$W"; cd "$REPO"
log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$EV/timeline.log"; }
rand_hex() { openssl rand -hex 24; }

if [[ ! -s "$W/rr.env" ]]; then
  (umask 077; cat > "$W/rr.env" <<EOT
WEB_ORIGIN=https://localhost:8453
TRUST_PROXY=1
WEB_BIND=127.0.0.1
WEB_PORT=$WEB_PORT
POSTGRES_PASSWORD=$(rand_hex)
REDIS_PASSWORD=$(rand_hex)
MINIO_ROOT_USER=worksync
MINIO_ROOT_PASSWORD=$(rand_hex)
S3_BUCKET=worksync-files
JWT_ACCESS_SECRET=$(openssl rand -base64 48 | tr -d '\n')
REFRESH_RECOVERY_SECRET=$(openssl rand -base64 48 | tr -d '\n')
LOG_LEVEL=info
WORKSYNC_VERSION=$WORKSYNC_VERSION
GITHUB_CLIENT_ID=drill-client
GITHUB_CLIENT_SECRET=$(rand_hex)
GITHUB_TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32 | tr -d '\n')
API_PUBLIC_URL=https://api.example.test
EOT
)
fi
compose() { docker compose -p "$P" --env-file "$W/rr.env" -f docker-compose.prod.yml "$@"; }
tool() { compose run --rm -T --no-deps -v "$HERE/rr-tool.cjs:/tmp/rr-tool.cjs:ro" -e NODE_PATH=/app/node_modules worker /tmp/rr-tool.cjs "$@" 2>/dev/null; }
drv() { RR_BASE="http://127.0.0.1:$WEB_PORT" RR_STATE="$W/state.json" node "$HERE/rr-driver.cjs" "$@"; }
snap() { # snap <name>: the durable states and the queue's view, and the effects
  tool states > "$EV/states-$1.json"; tool effects > "$EV/effects-$1.json"
  node -e '
    const s=JSON.parse(require("fs").readFileSync(process.argv[1]));
    const t={}; for (const r of s.rows) { const k=r.status+" / redis:"+r.redisJob; t[k]=(t[k]||0)+1; }
    console.log("  states", JSON.stringify(t), "queue", JSON.stringify(s.counts));' "$EV/states-$1.json" | tee -a "$EV/timeline.log"
}
all_done() { node -e '
  const s=JSON.parse(require("fs").readFileSync(process.argv[1]));
  process.exit(s.rows.length>0 && s.rows.every(r=>r.status==="COMPLETED"||r.status==="FAILED") ? 0 : 1)' "$EV/states-$1.json"; }
wait_done() { # wait_done <name> <max seconds>: polls once a minute
  local end=$((SECONDS+$2)); while true; do
    snap "$1"; if all_done "$1"; then return 0; fi
    (( SECONDS < end )) || return 1; sleep 60
  done; }

cleanup() { compose down -v --remove-orphans >/dev/null 2>&1 || true; }
log "bringing up the production stack (images tag $WORKSYNC_VERSION)"
compose up -d --no-build --wait >/dev/null 2>&1 || { compose ps; exit 1; }
compose ps --format '{{.Service}} {{.Status}}' | sort | tee -a "$EV/timeline.log"

drv register >/dev/null
node -e 'const s=require(process.argv[1]);console.log(s.ownerEmail+" "+s.devEmail)' "$W/state.json" > "$W/emails"
tool setup $(cat "$W/emails") > "$W/tool.json"
drv bootstrap "$W/tool.json" >/dev/null
log "A: normal operation, worker running: 3 tasks, 3 assignments, 3 GitHub deliveries"
drv batch A 3 >/dev/null
wait_done A-done 120 || { log "A did not finish"; exit 1; }
compose exec -T redis redis-cli config get appendonly | tr '\n' ' ' | tee -a "$EV/timeline.log"; echo | tee -a "$EV/timeline.log"
compose exec -T redis redis-cli config get appendfsync | tr '\n' ' ' | tee -a "$EV/timeline.log"; echo | tee -a "$EV/timeline.log"

log "B: worker stopped, 3 more of each, handed to Redis (no worker), then 'docker compose restart redis'"
compose stop worker >/dev/null 2>&1
drv batch B 3 >/dev/null
tool dispatch | tee -a "$EV/timeline.log"
snap B-before-restart
compose exec -T redis redis-cli dbsize | sed 's/^/  redis keys before: /' | tee -a "$EV/timeline.log"
compose restart redis >/dev/null 2>&1
compose up -d --wait redis >/dev/null 2>&1
compose exec -T redis redis-cli dbsize | sed 's/^/  redis keys after restart: /' | tee -a "$EV/timeline.log"
snap B-after-restart
log "B: worker started again"
compose start worker >/dev/null 2>&1
wait_done B-done 180 || { log "B did not finish"; exit 1; }

log "C: worker stopped, 3 more of each, handed to Redis, then Redis stopped, its data volume DELETED, started empty"
compose stop worker >/dev/null 2>&1
drv batch C 3 >/dev/null
tool dispatch | tee -a "$EV/timeline.log"
snap C-before-loss
compose rm -sf redis >/dev/null 2>&1   # the container goes with its data volume below
docker volume rm "${P}_redis_data" >/dev/null
compose up -d --wait redis >/dev/null 2>&1
snap C-after-loss

log "D: 3 more of each handed to the (empty) Redis, then 'docker compose kill -s KILL redis' at once"
drv batch D 3 >/dev/null
tool dispatch | tee -a "$EV/timeline.log"
compose kill -s KILL redis >/dev/null 2>&1
compose up -d --wait redis >/dev/null 2>&1
snap D-after-kill

log "worker started: the recovery of the work Redis lost runs by itself (first round at start, then every minute; messages become eligible 10 minutes after their hand-over)"
t0=$SECONDS
compose start worker >/dev/null 2>&1
wait_done final 1500 || { log "NOT everything finished within 25 minutes"; }
log "recovery took $((SECONDS-t0)) s from worker start"
compose logs --no-color worker > "$W/worker.log" 2>&1 || true
grep -E -i "deadlock" "$W/worker.log" > /dev/null && log "DEADLOCK text in worker log" || log "no deadlock text in the worker log"
compose logs --no-color postgres 2>&1 | grep -ci deadlock | sed 's/^/  deadlock lines in postgres log: /' | tee -a "$EV/timeline.log" || true
# keep the worker's own log lines about recovery, never anything else
grep -E "again|gave up|lease|failed for good|Dispatch round failed" "$W/worker.log" | sed -E 's/^[^{]*//' > "$EV/worker-recovery-lines.txt" || true
cp "$W/state.json" "$W/state.keep" ; node -e 'const s=require(process.argv[1]);console.log(JSON.stringify(s.expected))' "$W/state.json" > "$EV/expected.json"
rc=0; node "$HERE/rr-check.cjs" "$EV" | tee "$EV/result.txt" || rc=$?
log "cleanup"; cleanup
exit $rc
