#!/usr/bin/env bash
# Separate-container verification of the maintenance-lock coordination (ADR-041 decision 11(a), steps S4/S4R).
#   postgres:16-alpine (disposable, tmpfs)  <-  retention container(s) (worksync/api image, real compiled code)
#                                           <-  backup container(s) (worksync/backup image, real CLI and lock)
# Everything is created here, named ws-s4v-*, labelled, on its own network, and removed by name at the end.
# The deletion switch (RETENTION_DELETE_ENABLED) is "false" in every container. Nothing touches any other stack.
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${OUT:-$HERE/../lock-verify-evidence}"; WORK="${WORK:?set WORK to a private scratch dir}"
TAG="${WORKSYNC_VERSION:-s4r}"; P=ws-s4v; NET=$P-net; LABEL=com.worksync.verification=s4v
API=worksync/api:$TAG; BKI=worksync/backup:$TAG; MIG=worksync/migrate:$TAG; PGI=postgres:16-alpine
MINIO='chainguard/minio@sha256:7cba7a29c46ea160cf4680fec4071732fb46837c2ef403bd322cd8ed8a7c2589'
mkdir -p "$OUT" "$WORK"; chmod 700 "$WORK"; : > "$OUT/results.tsv"; : > "$OUT/commands.txt"
rnd() { openssl rand -hex 12; }
PGPW=$(rnd); SRC_U=src$(openssl rand -hex 3); SRC_P=$(rnd); OFF_U=off$(openssl rand -hex 3); OFF_P=$(rnd)
DBURL="postgresql://worksync:$PGPW@$P-pg:5432/worksync_s4v"
cat > "$WORK/backup.env" <<ENV
DATABASE_URL=$DBURL
S3_ENDPOINT=http://$P-src:9000
S3_BUCKET=$P-files
S3_ACCESS_KEY=$SRC_U
S3_SECRET_KEY=$SRC_P
S3_FORCE_PATH_STYLE=true
BACKUP_S3_ENDPOINT=http://$P-offsite:9000
BACKUP_S3_BUCKET=$P-backups
BACKUP_S3_ACCESS_KEY=$OFF_U
BACKUP_S3_SECRET_KEY=$OFF_P
BACKUP_S3_CREATE_BUCKET=true
BACKUP_ENCRYPTION_KEY=$(openssl rand -base64 32)
BACKUP_KEY_ID=s4v
ENV
chmod 600 "$WORK/backup.env"
PGENV=(-e PGHOST=$P-pg -e PGPORT=5432 -e PGUSER=worksync -e "PGPASSWORD=$PGPW" -e PGDATABASE=worksync_s4v)
LISTN=0
record() { printf '%s\n' "$*" >> "$OUT/commands.txt"; }
check() { # check <name> <command...>   (PASS if it exits 0)
  local name="$1"; shift
  if "$@"; then printf 'PASS\t%s\n' "$name" | tee -a "$OUT/results.tsv"; else printf 'FAIL\t%s\n' "$name" | tee -a "$OUT/results.tsv"; fi
}
info() { printf '\n== %s\n' "$*" | tee -a "$OUT/log.txt"; }
sql() { docker exec "$P-pg" psql -U worksync -d worksync_s4v -Atc "$1"; }
cleanup() {
  set +e
  info "cleanup (only ws-s4v-* resources created by this script)"
  for c in $(docker ps -aq --filter "label=$LABEL"); do docker rm -fv "$c" >/dev/null 2>&1; done
  docker network rm "$NET" >/dev/null 2>&1
  rm -f "$WORK/backup.env"
}
trap cleanup EXIT

dr() { local label="$1"; shift; record "docker run [$label] $(printf '%q ' "$@" | sed -E 's/(PASSWORD|SECRET|KEY)=[^ ]*/\1=***/g')"; docker run --label "$LABEL" "$@"; }
ret() { # ret <name> <mode> [docker args before image...]  -> retention container (foreground unless -d passed)
  local name="$1" mode="$2"; shift 2
  dr retention --name "$name" --network "$NET" -e "DATABASE_URL=$DBURL" -e RETENTION_DELETE_ENABLED=false "$@" \
    -v "$HERE:/verify:ro" --entrypoint /nodejs/bin/node "$API" /verify/retention-runner.cjs "$mode"
}
holder() { local name="$1"; shift; dr backup-holder --name "$name" --network "$NET" "${PGENV[@]}" "$@" -v "$HERE:/verify:ro" --entrypoint node "$BKI" /verify/backup-holder.cjs; }
# bkp <name> <lock wait seconds> [-d] <backup command...>   (the real backup CLI of the worksync/backup image)
bkp() { local name="$1" wait="$2"; shift 2; local d=(); if [[ "${1:-}" == -d ]]; then d=(-d); shift; fi
  dr backup "${d[@]}" --name "$name" --network "$NET" --env-file "$WORK/backup.env" -e "BACKUP_LOCK_WAIT_SECONDS=$wait" "$BKI" "$@"; }
wait_log() { # wait_log <container> <pattern> <seconds>
  local t=$(( $(date +%s) + $3 ))
  until docker logs "$1" 2>&1 | grep -q "$2"; do [[ $(date +%s) -ge $t ]] && return 1; sleep 0.3; done
}
plus() { if [[ "$1" =~ ^[0-9]+$ ]]; then echo $(( $1 + $2 )); else echo ERR; fi; }
total() { sql "SELECT count(*) FROM outbox_events"; }
eligible() { sql "SELECT count(*) FROM outbox_events WHERE status='COMPLETED' AND \"completedAt\" < now() - interval '30 days'"; }
protected_() { sql "SELECT count(*) FROM outbox_events WHERE NOT (status='COMPLETED' AND \"completedAt\" < now() - interval '30 days')"; }
# Number of complete backups in the offsite catalogue (the real `backup list`). Fail closed: if the list cannot be
# read or parsed it prints ERR, so a comparison with it can never pass by accident (two zeros are not "equal").
backups_complete() { local n=$RANDOM$RANDOM f; f="$OUT/list-$n.txt"; set +e
  bkp "$P-list-$n" 15 list > "$f" 2>&1; local rc=$?; set -e
  if [[ $rc -ne 0 ]]; then echo ERR; return 0; fi
  node -e 'let s=require("fs").readFileSync(process.argv[1],"utf8");try{s=s.slice(s.search(/^\[/m));console.log(JSON.parse(s).filter(e=>e.state==="complete").length)}catch{console.log("ERR")}' "$f"; }
jfield() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const l of s.split("\n")){try{const o=JSON.parse(l);if(o.event==="'"$1"'"){console.log(o["'"$2"'"]);return}}catch{}}})'; }

info "S0 set-up: network, postgres:16-alpine, source MinIO, offsite MinIO, schema, data"
docker network create --label "$LABEL" "$NET" >/dev/null
dr db -d --name $P-pg --network "$NET" --tmpfs /var/lib/postgresql/data -e POSTGRES_USER=worksync -e "POSTGRES_PASSWORD=$PGPW" -e POSTGRES_DB=worksync_s4v "$PGI" >/dev/null
dr src-minio -d --name $P-src --network "$NET" -e "MINIO_ROOT_USER=$SRC_U" -e "MINIO_ROOT_PASSWORD=$SRC_P" "$MINIO" server /data >/dev/null
dr offsite-minio -d --name $P-offsite --network "$NET" -e "MINIO_ROOT_USER=$OFF_U" -e "MINIO_ROOT_PASSWORD=$OFF_P" "$MINIO" server /data >/dev/null
for i in $(seq 1 60); do docker exec "$P-pg" psql -h 127.0.0.1 -U worksync -d worksync_s4v -Atc 'select 1' >/dev/null 2>&1 && break; sleep 1; done
sql "select version()" | tee -a "$OUT/log.txt"
dr migrate --rm --network "$NET" -e "DATABASE_URL=$DBURL" "$MIG" > "$OUT/migrate.log" 2>&1; tail -n 3 "$OUT/migrate.log"
# the source files bucket (the production bucket stand-in); retried until MinIO answers
for i in $(seq 1 40); do
  if dr mkbucket --rm --network "$NET" --env-file "$WORK/backup.env" --entrypoint node "$BKI" -e '
const {S3Client,CreateBucketCommand}=require("/app/node_modules/@aws-sdk/client-s3");
new S3Client({endpoint:process.env.S3_ENDPOINT,region:"us-east-1",forcePathStyle:true,credentials:{accessKeyId:process.env.S3_ACCESS_KEY,secretAccessKey:process.env.S3_SECRET_KEY}})
 .send(new CreateBucketCommand({Bucket:process.env.S3_BUCKET})).then(()=>console.log("bucket ok"),e=>{console.error(e.name);process.exit(1)})' >/dev/null 2>&1; then break; fi; sleep 1; done
sql "
INSERT INTO users(id,email,\"passwordHash\",name,\"updatedAt\") VALUES ('00000000-0000-7000-8000-000000000001','s4v@example.test','x','s4v',now());
INSERT INTO organizations(id,name,slug,\"ownerId\",\"updatedAt\") VALUES ('00000000-0000-7000-8000-000000000002','s4v','s4v','00000000-0000-7000-8000-000000000001',now());
INSERT INTO outbox_events(id,\"organizationId\",type,payload,status,\"createdAt\",\"completedAt\")
  SELECT gen_random_uuid(),'00000000-0000-7000-8000-000000000002','t','{}','COMPLETED', now()-interval '95 days', now()-interval '90 days' FROM generate_series(1,20000);
INSERT INTO outbox_events(id,\"organizationId\",type,payload,status,\"createdAt\",\"completedAt\")
  SELECT gen_random_uuid(),'00000000-0000-7000-8000-000000000002','t','{}','COMPLETED', now()-interval '2 days', now()-interval '1 day' FROM generate_series(1,200);
INSERT INTO outbox_events(id,\"organizationId\",type,payload,status,\"createdAt\")
  SELECT gen_random_uuid(),'00000000-0000-7000-8000-000000000002','t','{}',s::\"OutboxStatus\", now()-interval '95 days' FROM unnest(ARRAY['PENDING','DISPATCHED','FAILED']) s, generate_series(1,100);
" >/dev/null
INIT_TOTAL=$(total); INIT_ELIG=$(eligible); INIT_PROT=$(protected_)
echo "initial: total=$INIT_TOTAL eligible=$INIT_ELIG protected=$INIT_PROT" | tee -a "$OUT/log.txt"
bkp $P-bk-first 30 backup > "$OUT/s0-first-backup.out" 2>&1 || true
check "S0a a first real backup (separate container) succeeds, so the offsite catalogue exists" test "$(backups_complete)" = 1
check "S0 database is postgres:16-alpine, schema migrated, rows seeded" test "$INIT_ELIG" = 20000 -a "$INIT_PROT" = 500

info "S1 the deletion switch stays off: real RetentionService, RETENTION_DELETE_ENABLED=false"
ret $P-ret-cfg config > "$OUT/s1-config.jsonl"; cat "$OUT/s1-config.jsonl"
check "S1a switch is false in the retention container" grep -q '"deleteEnabled":false' "$OUT/s1-config.jsonl"
ret $P-ret-svc service > "$OUT/s1-service.jsonl" 2>&1 || true; cat "$OUT/s1-service.jsonl"
check "S1b real service: apply is REFUSED while the switch is off" grep -q '"mode":"apply","outcome":"refused"' "$OUT/s1-service.jsonl"
check "S1c no row deleted by the service" test "$(total)" = "$INIT_TOTAL"

info "S2 a BACKUP holds the lock (separate container): retention batches must change nothing"
holder $P-bk-holder -d -e HOLD_MS=9000 -e WAIT_MS=0 >/dev/null
check "S2a backup container took the lock" wait_log $P-bk-holder HOLDING 20
ret $P-ret-s2 batch -e LOOPS=3 -e LIMIT=100 > "$OUT/s2-batches.jsonl" 2>&1 || true; cat "$OUT/s2-batches.jsonl"
check "S2b every batch was REFUSED (busy) while the backup held the lock" test "$(grep -c '"outcome":"busy"' "$OUT/s2-batches.jsonl")" = 3
check "S2c no row deleted while the backup held the lock" test "$(total)" = "$INIT_TOTAL"
wait_log $P-bk-holder RELEASED 30 || true
ret $P-ret-s2b batch -e LOOPS=1 -e LIMIT=100 > "$OUT/s2-after.jsonl" 2>&1 || true; cat "$OUT/s2-after.jsonl"
check "S2d after the backup released the lock a batch deletes (100 rows)" grep -q '"outcome":"committed","removed":100' "$OUT/s2-after.jsonl"

info "S3 a RETENTION batch holds its transaction open (separate container): backup must wait, then proceed"
BEFORE=$(backups_complete)
ret $P-ret-hold batch -d -e LOOPS=1 -e LIMIT=50 -e HOLD_MS=16000 >/dev/null
check "S3a retention batch is inside its transaction (lock taken, rows deleted, not committed)" wait_log $P-ret-hold IN_TX 30
check "S3b the open batch's delete is invisible to others, lock is held (pg_locks)" test "$(sql "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND granted AND mode='ExclusiveLock' AND ((classid::bigint<<32)|objid::bigint)=hashtextextended('worksync:maintenance',0)")" = 1
set +e; bkp $P-bk-short 1 backup > "$OUT/s3-backup-short.out" 2>&1; RC=$?; set -e
echo "exit code $RC" | tee -a "$OUT/log.txt"; tail -n 3 "$OUT/s3-backup-short.out"
check "S3c backup with a 1 s wait FAILS (lock unavailable) while the batch is open" test "$RC" -ne 0
check "S3d the failed backup recorded no new complete backup" test "$(backups_complete)" = "$BEFORE"
bkp $P-bk-wait 90 -d backup >/dev/null
check "S3e a backup with a 90 s wait is WAITING for the lock" wait_log $P-bk-wait "held by another operation" 30
for i in $(seq 1 60); do docker ps -q --filter "name=^$P-ret-hold$" | grep -q . || break; sleep 1; done
for i in $(seq 1 120); do docker ps -q --filter "name=^$P-bk-wait$" | grep -q . || break; sleep 1; done
docker logs $P-ret-hold > "$OUT/s3-retention.jsonl" 2>&1 || true
docker logs $P-bk-wait > "$OUT/s3-backup-wait.jsonl" 2>&1 || true
BATCH_T1=$(grep '"event":"BATCH"' "$OUT/s3-retention.jsonl" | head -1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).t1))')
TAKEN=$(grep 'maintenance lock taken' "$OUT/s3-backup-wait.jsonl" | head -1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).time))')
BWRC=$(docker inspect -f '{{.State.ExitCode}}' $P-bk-wait)
echo "retention batch committed at $BATCH_T1, backup took the lock at $TAKEN (exit $BWRC)" | tee -a "$OUT/log.txt"
check "S3f the waiting backup took the lock only AFTER the batch committed (taken >= commit)" test -n "$BATCH_T1" -a -n "$TAKEN" -a "${TAKEN:-0}" -ge "${BATCH_T1:-1}"
check "S3g the waiting backup then completed (exit 0)" test "$BWRC" = 0
check "S3h exactly one more complete backup exists" test "$(backups_complete)" = "$(plus "$BEFORE" 1)"
check "S3i the batch deleted its 50 rows when it committed" grep -q '"outcome":"committed","removed":50' "$OUT/s3-retention.jsonl"
bkp $P-bk-verify 30 verify latest > "$OUT/s3-verify-latest.json" 2>&1 || true
check "S3j verify latest (download, checksum, decrypt) passes" bkp $P-bk-verify2 30 verify latest

info "S4 the run key is a DIFFERENT lock: one retention run at a time, and it never blocks a backup"
ret $P-ret-run1 runlock -d -e HOLD_MS=9000 >/dev/null
check "S4a retention container 1 holds the run key" wait_log $P-ret-run1 HOLDING 20
set +e; ret $P-ret-run2 runlock -e HOLD_MS=0 > "$OUT/s4-second.jsonl" 2>&1; RC2=$?; set -e; cat "$OUT/s4-second.jsonl"
check "S4b a second retention container does NOT get the run key (skipped, exit 3)" test "$RC2" = 3 -a "$(grep -c NOT_ACQUIRED "$OUT/s4-second.jsonl")" = 1
holder $P-bk-holder4 -e HOLD_MS=500 -e WAIT_MS=0 > "$OUT/s4-backup-holder.jsonl" 2>&1 || true; cat "$OUT/s4-backup-holder.jsonl"
check "S4c a backup container takes the shared lock while the run key is held (they are different keys)" grep -q '"event":"RELEASED"' "$OUT/s4-backup-holder.jsonl"
wait_log $P-ret-run1 RELEASED 30 || true
ret $P-ret-run3 runlock -e HOLD_MS=0 > "$OUT/s4-third.jsonl" 2>&1 || true
check "S4d the run key is free again after container 1 released it" grep -q RELEASED "$OUT/s4-third.jsonl"

info "S5 mixed version: an S4-style retention process holds the SHARED key for its whole run (session lock)"
ret $P-ret-s4old sessionlock -d -e HOLD_MS=9000 >/dev/null
check "S5a old-style retention container holds the shared key" wait_log $P-ret-s4old HOLDING 20
T5=$(total)
ret $P-ret-s5 batch -e LOOPS=3 -e LIMIT=100 > "$OUT/s5-batches.jsonl" 2>&1 || true; cat "$OUT/s5-batches.jsonl"
check "S5b every batch of the new code refuses (busy) and deletes nothing" test "$(grep -c '"outcome":"busy"' "$OUT/s5-batches.jsonl")" = 3 -a "$(total)" = "$T5"
set +e; bkp $P-bk-s5 1 backup > "$OUT/s5-backup.out" 2>&1; RC5=$?; set -e
check "S5c a backup (1 s wait) fails while the old-style process holds the key" test "$RC5" -ne 0
wait_log $P-ret-s4old RELEASED 30 || true

info "S6 contention: 2 retention containers in loops (10 s) against 4 sequential real backups"
BEFORE6=$(backups_complete); T6=$(total); E6=$(eligible); P6=$(protected_)
dr witness -d --name $P-witness --network "$NET" "${PGENV[@]}" -v "$HERE:/verify:ro" "$PGI" timeout 60 psql -X -At -q -f /verify/witness.sql >/dev/null
sleep 1
ret $P-ret-a batch -d -e DURATION_MS=24000 -e LIMIT=5 -e PAUSE_MS=15 >/dev/null
ret $P-ret-b batch -d -e DURATION_MS=24000 -e LIMIT=5 -e PAUSE_MS=15 >/dev/null
sleep 2
for i in 1 2 3 4; do bkp $P-bk-s6-$i 120 -d backup >/dev/null; for w in $(seq 1 180); do docker ps -q --filter "name=^$P-bk-s6-$i$" | grep -q . || break; sleep 1; done; done
for c in $P-ret-a $P-ret-b; do for w in $(seq 1 120); do docker ps -q --filter "name=^$c$" | grep -q . || break; sleep 1; done; done
for c in $P-ret-a $P-ret-b; do docker logs $c > "$OUT/s6-$c.jsonl" 2>&1; done
docker stop $P-witness >/dev/null 2>&1 || true; docker logs $P-witness 2>&1 | grep -E '^[0-9]+\|[0-9]+\|[0-9]+$' > "$OUT/s6-witness.txt" || true
for i in 1 2 3 4; do docker logs $P-bk-s6-$i > "$OUT/s6-backup-$i.jsonl" 2>&1; echo "backup $i exit $(docker inspect -f '{{.State.ExitCode}}' $P-bk-s6-$i)" >> "$OUT/s6-backup-exits.txt"; done
cat "$OUT/s6-backup-exits.txt"
node "$HERE/analyse-s6.cjs" "$OUT" > "$OUT/s6-analysis.json"; cat "$OUT/s6-analysis.json"
D6=$(node -e 'console.log(require(process.argv[1]).deleted)' "$OUT/s6-analysis.json")
check "S6a all 4 backups exited 0" test "$(grep -c 'exit 0' "$OUT/s6-backup-exits.txt")" = 4
check "S6b 4 more complete backups exist" test "$(backups_complete)" = "$(plus "$BEFORE6" 4)"
check "S6c retention batches only ever ended committed or busy (no error)" node -e 'process.exit(require(process.argv[1]).errors===0?0:1)' "$OUT/s6-analysis.json"
check "S6d contention really happened (busy batches > 0) and deletions happened (> 0)" node -e 'const a=require(process.argv[1]);process.exit(a.busy>0&&a.deleted>0?0:1)' "$OUT/s6-analysis.json"
check "S6e witness (separate container, ~5 ms samples): never a DELETE running without the key, never a DELETE while a backup holds it, and it saw both" node -e 'const w=require(process.argv[1]).witness;process.exit(w.samples>500&&w.deleteActive>0&&w.backupHolds>0&&w.deleteWithoutKey===0&&w.deleteWhileBackupHolds===0?0:1)' "$OUT/s6-analysis.json"
check "S6h no batch committed in the INTERIOR of a backup's lock window (log window minus 10 ms: the 'released' line is written after unlock + session close)" node -e 'process.exit(require(process.argv[1]).interiorOverlaps===0?0:1)' "$OUT/s6-analysis.json"
check "S6f row accounting is exact: eligible_before - deleted = eligible_after" test "$(eligible)" = "$((E6 - D6))"
check "S6g protected rows (not COMPLETED+old) are untouched" test "$(protected_)" = "$P6"

info "S7 final"
check "S7a retention deletion switch was false in every container started here" bash -c "! grep -q 'RETENTION_DELETE_ENABLED=true' '$OUT/commands.txt' && grep -q 'RETENTION_DELETE_ENABLED=false' '$OUT/commands.txt'"
check "S7b the service-level apply never deleted anything (S1c) and protected rows = $INIT_PROT" test "$(protected_)" = "$INIT_PROT"
sql "SELECT status, count(*) FROM outbox_events GROUP BY 1 ORDER BY 1" | tee "$OUT/final-counts.txt"
grep -c PASS "$OUT/results.tsv" | sed 's/^/PASS count: /'; grep -c FAIL "$OUT/results.tsv" | sed 's/^/FAIL count: /' || true
