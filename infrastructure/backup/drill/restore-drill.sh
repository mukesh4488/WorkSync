#!/usr/bin/env bash
# Restore drill (ADR-040): proves, on throw-away copies of the production stack, that a backup
# taken from a running WorkSync stack can be verified and restored into a brand-new, empty stack,
# and that the restored stack holds the same data and works.
#
#   source stack  (project wsm2src)   the production compose file, filled with real application data
#   offsite       (container wsm2-offsite)  a SECOND, throw-away MinIO: the offsite destination
#   restore stack (project wsm2rst)   a second copy of the production compose file, EMPTY volumes
#
# Nothing here touches any other stack, volume or file of yours. Secrets are generated into
# $DRILL_DIR (mode 700) and never printed or stored in the evidence. Needs docker, openssl, python3, node
# and Playwright's Chromium (for the browser journeys). Sandbox numbers are relative, not benchmarks.
#
#   infrastructure/backup/drill/restore-drill.sh all          # everything, then clean up
#   infrastructure/backup/drill/restore-drill.sh <step>...    # build | source | populate | backup | negative | restore | daemon | down
#
#   steps: build source populate backup negative restore scale large leak daemon down
#
# Environment: WORKSYNC_VERSION (image tag, default m2), DRILL_DIR, EVIDENCE_DIR, TLS_FRONT_CERT_DIR,
# BUILD_CA_BUNDLE (only for networks that re-sign https traffic), DRILL_COMPOSE_OVERRIDE (an extra Compose file
# added after the production ones, e.g. build settings of a restricted network; the product files stay unchanged).
set -Eeuo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
DRILL_DIR="${DRILL_DIR:-/tmp/worksync-m2-drill}"
EVIDENCE="${EVIDENCE_DIR:-$DRILL_DIR/evidence}"
TAG="${WORKSYNC_VERSION:-m2}"
CERT_DIR="${TLS_FRONT_CERT_DIR:-/tmp/worksync-tls}"
SRC=wsm2src
RST=wsm2rst
OFFSITE=wsm2-offsite
MINIO_IMAGE='chainguard/minio@sha256:7cba7a29c46ea160cf4680fec4071732fb46837c2ef403bd322cd8ed8a7c2589'
cd "$REPO"
mkdir -p "$DRILL_DIR" "$EVIDENCE"
chmod 700 "$DRILL_DIR"

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$EVIDENCE/drill.log"; }
now() { date +%s.%N; }
elapsed() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.1f", b - a }'; }
note() { printf '%s\n' "$*" >> "$EVIDENCE/timings.txt"; }

compose() {
  local project="$1"
  shift
  BUILD_CA_BUNDLE="${BUILD_CA_BUNDLE:-/dev/null}" docker compose -p "$project" --env-file "$DRILL_DIR/$project.env" \
    -f docker-compose.prod.yml -f infrastructure/docker/verify/docker-compose.tls-front.yml \
    ${DRILL_COMPOSE_OVERRIDE:+-f "$DRILL_COMPOSE_OVERRIDE"} "$@"
}
# One-off container of the backup image in a stack (stdin closed unless given).
bk() { local project="$1"; shift; compose "$project" run --rm -T "$@"; }

expect_exit() { # expect_exit <exit code> <label> <command...>
  local want="$1" label="$2" out got
  shift 2
  set +e
  out="$("$@" 2>&1)"
  got=$?
  set -e
  printf '=== %s\nexpected exit %s, got %s\n%s\n\n' "$label" "$want" "$got" "$out" >> "$EVIDENCE/negative-tests.txt"
  if [[ "$got" != "$want" ]]; then
    log "FAIL  $label (exit $got, expected $want)"
    printf '%s\n' "$out" | tail -5
    return 1
  fi
  log "PASS  $label (exit $got)"
  LAST_OUT="$out"
}

rand_hex() { openssl rand -hex 24; }
rand_b64() { openssl rand -base64 "$1" | tr -d '\n'; }

init() {
  [[ -s "$CERT_DIR/tls.crt" ]] || {
    mkdir -p "$CERT_DIR"
    openssl req -x509 -newkey rsa:2048 -nodes -days 7 -keyout "$CERT_DIR/tls.key" -out "$CERT_DIR/tls.crt" \
      -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" 2>/dev/null
  }
  if [[ ! -s "$DRILL_DIR/secrets.env" ]]; then
    umask 077
    cat > "$DRILL_DIR/secrets.env" <<EOF
JWT_ACCESS_SECRET=$(rand_b64 48)
REFRESH_RECOVERY_SECRET=$(rand_b64 48)
OFFSITE_USER=offsite$(openssl rand -hex 4)
OFFSITE_PASSWORD=$(rand_hex)
BACKUP_ENCRYPTION_KEY=$(rand_b64 32)
WRONG_ENCRYPTION_KEY=$(rand_b64 32)
SRC_POSTGRES_PASSWORD=$(rand_hex)
SRC_REDIS_PASSWORD=$(rand_hex)
SRC_MINIO_PASSWORD=$(rand_hex)
RST_POSTGRES_PASSWORD=$(rand_hex)
RST_REDIS_PASSWORD=$(rand_hex)
RST_MINIO_PASSWORD=$(rand_hex)
EOF
  fi
  # shellcheck disable=SC1091
  source "$DRILL_DIR/secrets.env"
  local project port origin web
  for project in "$SRC" "$RST"; do
    if [[ "$project" == "$SRC" ]]; then port=8443; web=8080; else port=8444; web=8081; fi
    local pg="${project/wsm2src/SRC}"; pg="${pg/wsm2rst/RST}"
    origin="https://localhost:$port"
    (
      umask 077
      cat > "$DRILL_DIR/$project.env" <<EOF
WEB_ORIGIN=$origin
TRUST_PROXY=2
WEB_BIND=127.0.0.1
WEB_PORT=$web
TLS_FRONT_PORT=$port
TLS_FRONT_CERT_DIR=$CERT_DIR
POSTGRES_PASSWORD=$(eval echo "\$${pg}_POSTGRES_PASSWORD")
REDIS_PASSWORD=$(eval echo "\$${pg}_REDIS_PASSWORD")
MINIO_ROOT_USER=worksync
MINIO_ROOT_PASSWORD=$(eval echo "\$${pg}_MINIO_PASSWORD")
S3_BUCKET=worksync-files
JWT_ACCESS_SECRET=$JWT_ACCESS_SECRET
REFRESH_RECOVERY_SECRET=$REFRESH_RECOVERY_SECRET
LOG_LEVEL=info
WORKSYNC_VERSION=$TAG
BACKUP_S3_ENDPOINT=http://$OFFSITE:9000
BACKUP_S3_BUCKET=worksync-backups
BACKUP_S3_ACCESS_KEY=$OFFSITE_USER
BACKUP_S3_SECRET_KEY=$OFFSITE_PASSWORD
BACKUP_S3_CREATE_BUCKET=true
BACKUP_ENCRYPTION_KEY=$BACKUP_ENCRYPTION_KEY
BACKUP_KEY_ID=drill1
EOF
    )
  done
}

step_build() {
  init
  log "building all images (tag $TAG)"
  local t0 t1
  t0="$(now)"
  BUILD_CA_BUNDLE="${BUILD_CA_BUNDLE:-/dev/null}" compose "$SRC" --profile backup build
  t1="$(now)"
  note "image build (cached layers where possible): $(elapsed "$t0" "$t1") s"
}

offsite_up() {
  docker rm -f "$OFFSITE" >/dev/null 2>&1 || true
  # shellcheck disable=SC1091
  source "$DRILL_DIR/secrets.env"
  docker run -d --name "$OFFSITE" -e MINIO_ROOT_USER="$OFFSITE_USER" -e MINIO_ROOT_PASSWORD="$OFFSITE_PASSWORD" \
    "$MINIO_IMAGE" server /data >/dev/null
  wait_offsite
  log "offsite MinIO (separate container, no published port) is up"
}

wait_offsite() {
  for _ in $(seq 1 60); do
    if docker exec "$OFFSITE" bash -c 'exec 3<>/dev/tcp/127.0.0.1/9000 && printf "GET /minio/health/live HTTP/1.0\r\nHost: x\r\n\r\n" >&3 && read -r l <&3 && [[ "$l" == *" 200 "* ]]' 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  log "FAIL offsite MinIO did not become healthy"
  return 1
}

step_source() {
  init
  log "starting the SOURCE stack ($SRC): fresh volumes, production compose file"
  local t0 t1
  t0="$(now)"
  compose "$SRC" up -d --wait
  t1="$(now)"
  note "source stack up and healthy: $(elapsed "$t0" "$t1") s"
  docker ps -q --filter "name=$OFFSITE" | grep -q . || offsite_up
  docker network connect "${SRC}_edge" "$OFFSITE" 2>/dev/null || true
  log "source stack healthy"
}

fingerprint() { # fingerprint <project> <output file>
  bk "$1" --no-deps --entrypoint node backup --input-type=module - < infrastructure/backup/drill/fingerprint.mjs > "$2"
}

step_populate() {
  init
  log "populating the source stack with the deployed browser journey (two organizations)"
  export NODE_EXTRA_CA_CERTS="$CERT_DIR/tls.crt"
  for n in 1 2; do
    DEPLOYED_URL="https://localhost:8443" npx playwright test -c e2e/playwright.deployed.config.ts \
      > "$EVIDENCE/playwright-source-$n.txt" 2>&1 || { tail -20 "$EVIDENCE/playwright-source-$n.txt"; return 1; }
    tail -3 "$EVIDENCE/playwright-source-$n.txt" | tr '\n' ' '; echo
  done
  fingerprint "$SRC" "$EVIDENCE/fingerprint-source.json"
  python3 - "$EVIDENCE/fingerprint-source.json" <<'EOF'
import json, sys
f = json.load(open(sys.argv[1]))
rows = sum(t["rows"] for t in f["tables"].values())
print(f"source: {len(f['tables'])} tables, {rows} rows, {len(f['migrations'])} migrations, {len(f['objects'])} stored objects, {sum(o['size'] for o in f['objects'].values())} object bytes")
EOF
  # who/what to look for after the restore
  compose "$SRC" exec -T postgres psql -U worksync -d worksync -At -F '|' -c \
    "select u.email, a.\"organizationId\", a.\"taskId\", a.id, a.\"storageKey\" from attachments a join users u on u.id = a.\"uploadedById\" order by a.\"createdAt\" limit 1" \
    > "$DRILL_DIR/probe.txt"
  [[ -s "$DRILL_DIR/probe.txt" ]] || { log "FAIL no attachment in the source data"; return 1; }
  log "source populated"
}

latest_id() { grep -o '"backupId": "[0-9TZ]*"' <<<"$1" | tail -1 | grep -o '[0-9]\{8\}T[0-9]\{6\}Z'; }

step_backup() {
  init
  log "backup 1 of the source stack to the offsite destination"
  local t0 t1 out
  t0="$(now)"
  out="$(bk "$SRC" backup backup | tee "$EVIDENCE/backup-1.out")"
  t1="$(now)"
  echo "$out" | grep -v '^{"level"' | head -40 | tee "$EVIDENCE/backup-1.summary.json" >/dev/null
  BACKUP1="$(latest_id "$out")"
  echo "$BACKUP1" > "$DRILL_DIR/backup1.id"
  note "backup 1 ($BACKUP1) incl. read-back verification: $(elapsed "$t0" "$t1") s"
  log "backup 1 = $BACKUP1 in $(elapsed "$t0" "$t1") s"
  bk "$SRC" backup list | tee "$EVIDENCE/list-after-backup-1.json" | head -20
  bk "$SRC" backup status | tee "$EVIDENCE/status.json"
  bk "$SRC" backup retention-plan | tee "$EVIDENCE/retention-plan.json"
  t0="$(now)"
  bk "$SRC" backup verify latest | tee "$EVIDENCE/verify-latest.json"
  t1="$(now)"
  note "verify (download + checksum + decrypt) of backup 1: $(elapsed "$t0" "$t1") s"
}

step_negative() {
  init
  # shellcheck disable=SC1091
  source "$DRILL_DIR/secrets.env"
  : > "$EVIDENCE/negative-tests.txt"
  BACKUP1="$(cat "$DRILL_DIR/backup1.id")"
  fingerprint "$SRC" "$DRILL_DIR/fp-before-negative.json"

  log "-- backup guards"
  expect_exit 2 "no offsite destination configured: refuses to run" bk "$SRC" -e BACKUP_S3_ENDPOINT= backup backup
  grep -q "no offsite backup destination" <<<"$LAST_OUT"
  expect_exit 3 "destination is the stack's own production MinIO: refused" \
    bk "$SRC" -e BACKUP_S3_ENDPOINT=http://minio:9000 -e BACKUP_S3_BUCKET=somewhere-else \
      -e BACKUP_S3_ACCESS_KEY=worksync -e BACKUP_S3_SECRET_KEY=irrelevant backup backup
  grep -q "different, offsite service" <<<"$LAST_OUT"
  expect_exit 2 "encryption key missing: refuses to run" bk "$SRC" -e BACKUP_ENCRYPTION_KEY= backup backup
  expect_exit 2 "encryption key too short: refuses to run" bk "$SRC" -e BACKUP_ENCRYPTION_KEY=c2hvcnQ= backup backup

  log "-- unavailable backup storage"
  local count_before count_after
  count_before="$(bk "$SRC" backup list | grep -c '"state": "complete"')"
  docker stop "$OFFSITE" >/dev/null
  local t0 t1
  t0="$(now)"
  expect_exit 1 "offsite storage is down: the backup fails, loudly" bk "$SRC" backup backup
  t1="$(now)"
  note "backup against an unreachable destination fails after $(elapsed "$t0" "$t1") s"
  docker start "$OFFSITE" >/dev/null
  wait_offsite
  count_after="$(bk "$SRC" backup list | grep -c '"state": "complete"')"
  [[ "$count_before" == "$count_after" ]] && log "PASS  no backup was recorded by the failed run ($count_after complete backup)" \
    || { log "FAIL a failed run left a complete backup behind"; return 1; }

  log "-- wrong key"
  expect_exit 1 "verify with another encryption key: detected as a different key" \
    bk "$SRC" -e BACKUP_ENCRYPTION_KEY="$WRONG_ENCRYPTION_KEY" backup verify latest
  # a manifest that does not authenticate is "invalid", never "latest"
  grep -q "different encryption key\|there is no complete backup" <<<"$LAST_OUT"

  log "-- the live (production) database and bucket are never overwritten"
  local pgpw minpw live
  pgpw="$(grep POSTGRES_PASSWORD "$DRILL_DIR/$SRC.env" | cut -d= -f2)"
  minpw="$(grep MINIO_ROOT_PASSWORD "$DRILL_DIR/$SRC.env" | cut -d= -f2)"
  live=(-e "RESTORE_DATABASE_URL=postgresql://worksync:${pgpw}@postgres:5432/worksync"
    -e RESTORE_S3_ENDPOINT=http://minio:9000 -e RESTORE_S3_BUCKET=worksync-files
    -e RESTORE_S3_ACCESS_KEY=worksync -e "RESTORE_S3_SECRET_KEY=${minpw}")
  expect_exit 3 "restore into the live database (holds data): refused" bk "$SRC" "${live[@]}" backup restore latest
  grep -q "already holds data" <<<"$LAST_OUT"
  expect_exit 3 "restore with --allow-non-empty into the live database: still refused without --replace-live-data" \
    bk "$SRC" "${live[@]}" backup restore latest --allow-non-empty
  grep -q "live application database" <<<"$LAST_OUT"
  expect_exit 2 "restore with no target named: refused (the target is never guessed)" bk "$SRC" backup restore latest
  grep -q "RESTORE_DATABASE_URL is not set" <<<"$LAST_OUT"
  fingerprint "$SRC" "$DRILL_DIR/fp-after-negative.json"
  cmp -s "$DRILL_DIR/fp-before-negative.json" "$DRILL_DIR/fp-after-negative.json" \
    && log "PASS  production database and files unchanged after all refused operations (fingerprints identical)" \
    || { log "FAIL production data changed"; return 1; }
  cp "$DRILL_DIR/fp-after-negative.json" "$EVIDENCE/fingerprint-source-after-negative.json"
}

# Damaging backup 2 on purpose, then repairing it (used by the restore step, which needs the restore stack).
tamper() { # tamper <get|put> <key>
  local mode="$1" key="$2"
  bk "$SRC" -v "$REPO/infrastructure/backup/drill/s3-object.mjs:/app/drill/s3-object.mjs:ro" \
    --entrypoint node backup /app/drill/s3-object.mjs "$mode" "$key"
}

step_restore() {
  init
  # shellcheck disable=SC1091
  source "$DRILL_DIR/secrets.env"
  BACKUP1="$(cat "$DRILL_DIR/backup1.id")"
  sleep 1 # backup ids are per second
  log "backup 2 (to be damaged on purpose)"
  local out
  out="$(bk "$SRC" backup backup | tee "$EVIDENCE/backup-2.out")"
  local b2
  b2="$(latest_id "$out")"
  note "backup 2 id: $b2"
  local prefix="worksync/backups/$b2"

  log "RESTORE STACK: brand-new, empty volumes (project $RST), data services only"
  local T0 t0 t1
  T0="$(now)"
  compose "$RST" up -d --wait postgres minio
  # The backup container reaches the offsite service over the stack's "edge" network (the data
  # network has no outside access). Create the stack's networks, then attach the offsite service.
  compose "$RST" create backup >/dev/null
  docker network connect "${RST}_edge" "$OFFSITE" 2>/dev/null || true
  t1="$(now)"
  note "restore stack data services up and healthy (empty): $(elapsed "$T0" "$t1") s"
  local pgpw minpw
  pgpw="$(grep POSTGRES_PASSWORD "$DRILL_DIR/$RST.env" | cut -d= -f2)"
  minpw="$(grep MINIO_ROOT_PASSWORD "$DRILL_DIR/$RST.env" | cut -d= -f2)"
  local target=(-e "RESTORE_DATABASE_URL=postgresql://worksync:${pgpw}@postgres:5432/worksync"
    -e RESTORE_S3_ENDPOINT=http://minio:9000 -e RESTORE_S3_BUCKET=worksync-files
    -e RESTORE_S3_ACCESS_KEY=worksync -e "RESTORE_S3_SECRET_KEY=${minpw}")
  fingerprint_empty() { compose "$RST" exec -T postgres psql -U worksync -d worksync -At -c "select count(*) from pg_tables where schemaname='public'"; }
  [[ "$(fingerprint_empty)" == "0" ]] && log "restore target database is empty (0 tables)"

  log "-- damaged backups are refused, the target stays empty"
  tamper get "$prefix/database.dump.enc" > "$DRILL_DIR/b2-db.orig"
  tamper get "$prefix/files.tar.enc" > "$DRILL_DIR/b2-files.orig"
  python3 - "$DRILL_DIR/b2-db.orig" "$DRILL_DIR/b2-db.bad" <<'EOF'
import sys
data = bytearray(open(sys.argv[1], 'rb').read())
data[len(data) // 2] ^= 0x01            # one flipped bit in the middle of the encrypted database dump
open(sys.argv[2], 'wb').write(data)
EOF
  python3 - "$DRILL_DIR/b2-files.orig" "$DRILL_DIR/b2-files.cut" <<'EOF'
import sys
data = open(sys.argv[1], 'rb').read()
open(sys.argv[2], 'wb').write(data[: len(data) - 40])   # the encrypted file archive cut short
EOF
  tamper put "$prefix/database.dump.enc" < "$DRILL_DIR/b2-db.bad"
  expect_exit 1 "one flipped bit in the database dump: verify refuses it" bk "$SRC" backup verify "$b2"
  expect_exit 1 "one flipped bit in the database dump: restore (latest) refuses it before touching the target" \
    bk "$RST" "${target[@]}" backup restore latest
  [[ "$(fingerprint_empty)" == "0" ]] && log "PASS  target database still empty after the refused restore"
  tamper put "$prefix/database.dump.enc" < "$DRILL_DIR/b2-db.orig"
  tamper put "$prefix/files.tar.enc" < "$DRILL_DIR/b2-files.cut"
  expect_exit 1 "file archive truncated: verify refuses it" bk "$SRC" backup verify "$b2"
  tamper put "$prefix/files.tar.enc" < "$DRILL_DIR/b2-files.orig"
  log "backup 2 repaired (original bytes put back)"
  expect_exit 0 "after repair, verify passes again" bk "$SRC" backup verify "$b2"

  log "-- dry run (verifies the backup and the target, restores nothing)"
  expect_exit 0 "restore --dry-run" bk "$RST" "${target[@]}" backup restore latest --dry-run

  log "-- THE RESTORE (latest backup = $b2) into the empty restore stack"
  t0="$(now)"
  bk "$RST" "${target[@]}" backup restore latest | tee "$EVIDENCE/restore.out"
  t1="$(now)"
  note "RESTORE command (verify backup + restore database + restore files): $(elapsed "$t0" "$t1") s"
  log "restore command finished in $(elapsed "$t0" "$t1") s"

  log "-- compare the restored data with the source (before the application starts)"
  fingerprint "$RST" "$EVIDENCE/fingerprint-restored-before-app.json"
  if cmp -s "$EVIDENCE/fingerprint-source.json" "$EVIDENCE/fingerprint-restored-before-app.json"; then
    log "PASS  every table (rows + MD5 of all rows), every migration and every stored file are identical"
  else
    log "FAIL fingerprints differ"
    diff <(python3 -m json.tool --sort-keys "$EVIDENCE/fingerprint-source.json") \
         <(python3 -m json.tool --sort-keys "$EVIDENCE/fingerprint-restored-before-app.json") | head -30
    return 1
  fi

  log "-- start the rest of the stack: migrations must find nothing to apply"
  t0="$(now)"
  compose "$RST" up -d --wait
  t1="$(now)"
  note "application services up and healthy after the restore: $(elapsed "$t0" "$t1") s"
  compose "$RST" logs migrate 2>&1 | tail -6 | tee "$EVIDENCE/restored-migrate.log"
  grep -q "No pending migrations to apply" "$EVIDENCE/restored-migrate.log" \
    && log "PASS  prisma migrate deploy on the restored database: No pending migrations to apply" \
    || { log "FAIL migrate reported pending migrations"; return 1; }
  fingerprint "$RST" "$EVIDENCE/fingerprint-restored-after-app.json"
  cmp -s "$EVIDENCE/fingerprint-source.json" "$EVIDENCE/fingerprint-restored-after-app.json" \
    && log "PASS  data still identical after migrate and application start" || { log "FAIL data changed on start"; return 1; }

  log "-- the application on the restored stack"
  export NODE_EXTRA_CA_CERTS="$CERT_DIR/tls.crt"
  local email org task att key sha
  IFS='|' read -r email org task att key < "$DRILL_DIR/probe.txt"
  sha="$(python3 -c "import json,sys; print(json.load(open('$EVIDENCE/fingerprint-source.json'))['objects']['$key']['sha256'])")"
  BASE_URL=https://localhost:8444 EMAIL="$email" PASSWORD='Str0ngPassword!' ORG_ID="$org" TASK_ID="$task" \
    ATTACHMENT_ID="$att" EXPECTED_SHA256="$sha" node infrastructure/backup/drill/verify-restored-app.mjs \
    | tee "$EVIDENCE/restored-app-check.json"
  local T1
  T1="$(now)"
  note "TOTAL from empty volumes to verified application (login, data, attachment): $(elapsed "$T0" "$T1") s"
  DEPLOYED_URL="https://localhost:8444" npx playwright test -c e2e/playwright.deployed.config.ts \
    > "$EVIDENCE/playwright-restored.txt" 2>&1 && tail -3 "$EVIDENCE/playwright-restored.txt" | tr '\n' ' ' \
    || { tail -20 "$EVIDENCE/playwright-restored.txt"; return 1; }
  echo
  log "the full browser journey (register, task, attachment, live collaboration) passes on the restored stack"
  fingerprint "$RST" "$EVIDENCE/fingerprint-restored-after-journey.json"

  log "-- repeating a restore is safe: files only, onto the now non-empty bucket"
  expect_exit 3 "restoring files again onto a non-empty bucket needs --allow-non-empty" bk "$RST" "${target[@]}" backup restore latest --only files
  expect_exit 3 "--allow-non-empty alone is not enough on the stack's own (live) bucket" \
    bk "$RST" "${target[@]}" backup restore latest --only files --allow-non-empty
  expect_exit 0 "restore --only files --allow-non-empty --replace-live-data (idempotent)" \
    bk "$RST" "${target[@]}" backup restore latest --only files --allow-non-empty --replace-live-data
  expect_exit 3 "restoring the database again onto a non-empty database is refused" \
    bk "$RST" "${target[@]}" backup restore latest --only database
  fingerprint "$RST" "$EVIDENCE/fingerprint-restored-final.json"
  cmp -s "$EVIDENCE/fingerprint-restored-after-journey.json" "$EVIDENCE/fingerprint-restored-final.json" \
    && log "PASS  the repeated file restore changed nothing (the journey's own new data is still there, fingerprint identical)" \
    || { log "FAIL the repeated restore changed the restored stack"; return 1; }
}

step_scale() {
  init
  # shellcheck disable=SC1091
  source "$DRILL_DIR/secrets.env"
  local rows="${SCALE_ROWS:-3000000}" spw rpw
  spw="$(grep POSTGRES_PASSWORD "$DRILL_DIR/$SRC.env" | cut -d= -f2)"
  rpw="$(grep POSTGRES_PASSWORD "$DRILL_DIR/$RST.env" | cut -d= -f2)"
  log "scale measurement: a scratch database of $rows random rows next to the real one (the application data is not touched)"
  compose "$SRC" exec -T postgres psql -U worksync -d postgres -q -c "drop database if exists drill_scale" -c "create database drill_scale"
  compose "$SRC" exec -T postgres psql -U worksync -d drill_scale -q <<EOF2
create table _prisma_migrations (migration_name text, finished_at timestamptz, rolled_back_at timestamptz);
insert into _prisma_migrations values ('scale_probe', now(), null);
create table bulk (id bigserial primary key, payload text not null);
insert into bulk (payload) select md5(random()::text) || md5(random()::text) || md5(random()::text) from generate_series(1, $rows);
create index bulk_payload on bulk (payload);
EOF2
  local size agg_src agg_rst t0 t1
  size="$(compose "$SRC" exec -T postgres psql -U worksync -d drill_scale -At -c "select pg_size_pretty(pg_database_size('drill_scale'))")"
  agg_src="$(compose "$SRC" exec -T postgres psql -U worksync -d drill_scale -At -c "select count(*), md5(string_agg(payload, ',' order by id)) from bulk")"
  note "scale database: $rows rows, $size on disk"
  t0="$(now)"
  bk "$SRC" -e "DATABASE_URL=postgresql://worksync:${spw}@postgres:5432/drill_scale" -e BACKUP_S3_PREFIX=scale backup backup \
    > "$EVIDENCE/scale-backup.out"
  t1="$(now)"
  note "scale backup ($size database, includes pg_dump, encrypt, upload and read-back verification): $(elapsed "$t0" "$t1") s"
  grep -o '"encryptedBytes":[0-9]*,"migrations' "$EVIDENCE/scale-backup.out" | head -1 | tee -a "$EVIDENCE/timings.txt"
  compose "$RST" exec -T postgres psql -U worksync -d postgres -q -c "drop database if exists drill_scale_restored" -c "create database drill_scale_restored"
  t0="$(now)"
  bk "$RST" -e BACKUP_S3_PREFIX=scale \
    -e "RESTORE_DATABASE_URL=postgresql://worksync:${rpw}@postgres:5432/drill_scale_restored" \
    -e RESTORE_S3_ENDPOINT=http://minio:9000 -e RESTORE_S3_BUCKET=worksync-files -e RESTORE_S3_ACCESS_KEY=worksync \
    -e "RESTORE_S3_SECRET_KEY=$(grep MINIO_ROOT_PASSWORD "$DRILL_DIR/$RST.env" | cut -d= -f2)" \
    backup restore latest --only database | tee "$EVIDENCE/scale-restore.out" | tail -12
  t1="$(now)"
  note "scale RESTORE command ($size database: verify download+decrypt, then pg_restore): $(elapsed "$t0" "$t1") s"
  agg_rst="$(compose "$RST" exec -T postgres psql -U worksync -d drill_scale_restored -At -c "select count(*), md5(string_agg(payload, ',' order by id)) from bulk")"
  [[ "$agg_src" == "$agg_rst" ]] && log "PASS  scale database restored identically ($agg_src)" || { log "FAIL scale data differs: $agg_src vs $agg_rst"; return 1; }
  compose "$SRC" exec -T postgres psql -U worksync -d postgres -q -c "drop database drill_scale"
  compose "$RST" exec -T postgres psql -U worksync -d postgres -q -c "drop database drill_scale_restored"
}

step_large() {
  init
  log "large-file path against the real offsite storage: 200 MiB (then 800 MiB) encrypted multipart upload, download, decrypt"
  bk "$SRC" -v "$REPO/infrastructure/backup/drill/large-check.mjs:/app/drill/large-check.mjs:ro" \
    --entrypoint node backup /app/drill/large-check.mjs | tee "$EVIDENCE/large-check.json"
  log "same check with 800 MiB: memory must not grow with the size"
  bk "$SRC" -e LARGE_MIB=800 -v "$REPO/infrastructure/backup/drill/large-check.mjs:/app/drill/large-check.mjs:ro" \
    --entrypoint node backup /app/drill/large-check.mjs | tee "$EVIDENCE/large-check-800.json"
}

step_leak() {
  init
  # shellcheck disable=SC1091
  source "$DRILL_DIR/secrets.env"
  log "what the offsite destination (and its operator) can see"
  local id key listing
  id="$(cat "$DRILL_DIR/backup1.id")"
  key="worksync/backups/$id"
  for name in database.dump.enc files.tar.enc; do
    tamper get "$key/$name" > "$DRILL_DIR/leak-$name"
  done
  # plaintext markers that WOULD be there without encryption
  local bad=0 marker file
  for file in "$DRILL_DIR/leak-database.dump.enc" "$DRILL_DIR/leak-files.tar.enc"; do
    for marker in PGDMP example.com "Deployed Project" "release-notes" "WorkSync deployed-stack attachment" "_prisma_migrations" "ustar"; do
      if grep -aq -- "$marker" "$file"; then log "FAIL plaintext '$marker' found in $(basename "$file")"; bad=1; fi
    done
  done
  [[ $bad == 0 ]] && log "PASS  no plaintext marker (dump header, e-mail domain, project, file name, table name, tar magic) in either stored file"
  # the secrets must not appear anywhere in the evidence
  local name leaked=0
  for name in JWT_ACCESS_SECRET REFRESH_RECOVERY_SECRET OFFSITE_PASSWORD BACKUP_ENCRYPTION_KEY WRONG_ENCRYPTION_KEY \
              SRC_POSTGRES_PASSWORD SRC_REDIS_PASSWORD SRC_MINIO_PASSWORD RST_POSTGRES_PASSWORD RST_REDIS_PASSWORD RST_MINIO_PASSWORD; do
    if grep -rqF -- "$(grep "^$name=" "$DRILL_DIR/secrets.env" | cut -d= -f2-)" "$EVIDENCE"; then log "FAIL secret $name appears in the evidence"; leaked=1; fi
  done
  [[ $leaked == 0 ]] && log "PASS  none of the 11 generated secrets appears in the evidence files or logs"
  # and not in the logs of the containers that handled them
  local c found=0
  for c in $(docker ps -aq --filter "name=wsm2"); do
    for name in BACKUP_ENCRYPTION_KEY OFFSITE_PASSWORD; do
      if docker logs "$c" 2>&1 | grep -qF -- "$(grep "^$name=" "$DRILL_DIR/secrets.env" | cut -d= -f2-)"; then found=1; log "FAIL $name in logs of $c"; fi
    done
  done
  [[ $found == 0 ]] && log "PASS  encryption key and offsite password appear in no container log"
  return $((bad + leaked + found))
}

step_daemon() {
  init
  log "the scheduled service (profile backup): catches up at start, reports healthy, hardened container"
  BACKUP_S3_PREFIX=daemon-test compose "$SRC" --profile backup up -d --wait --no-deps backup
  local cid
  cid="$(compose "$SRC" --profile backup ps -q backup)"
  docker inspect "$cid" --format 'health={{.State.Health.Status}} user={{.Config.User}} readonly={{.HostConfig.ReadonlyRootfs}} capdrop={{.HostConfig.CapDrop}} secopt={{.HostConfig.SecurityOpt}} mounts={{len .Mounts}}' | tee "$EVIDENCE/daemon-container.txt"
  docker logs "$cid" 2>&1 | grep -E '"msg":"(backup service started|backup started|backup complete|next backup scheduled)' | cut -c1-200 | tee "$EVIDENCE/daemon.log"
  BACKUP_S3_PREFIX=daemon-test bk "$SRC" backup list | tee "$EVIDENCE/daemon-list.json" | head -12
  compose "$SRC" --profile backup stop backup >/dev/null
  compose "$SRC" --profile backup rm -f backup >/dev/null
}

step_down() {
  log "cleaning up: both stacks with their volumes, the offsite container"
  compose "$SRC" --profile backup down -v --remove-orphans >/dev/null 2>&1 || true
  compose "$RST" --profile backup down -v --remove-orphans >/dev/null 2>&1 || true
  docker rm -f "$OFFSITE" >/dev/null 2>&1 || true
}

main() {
  local steps=("$@")
  [[ "${steps[0]:-}" == all ]] && steps=(build source populate backup negative restore scale large leak daemon down)
  for step in "${steps[@]}"; do
    case "$step" in
      build) step_build ;; source) step_source ;; populate) step_populate ;; backup) step_backup ;;
      negative) step_negative ;; restore) step_restore ;; scale) step_scale ;; large) step_large ;; leak) step_leak ;; daemon) step_daemon ;; down) step_down ;;
      *) echo "unknown step: $step" >&2; exit 2 ;;
    esac
  done
}
main "$@"
