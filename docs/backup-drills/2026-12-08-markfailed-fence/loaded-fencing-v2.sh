#!/bin/bash
# usage: loaded-fencing-v2.sh <iterations> <outdir>
# Six busy loops + repeated runs of the fencing spec. Records the exit code of every run. Stops at the first failure (no retry).
OUT="$2"
cd /home/user/WorkSync/apps/api
set -a; . ../../.env; set +a; unset NODE_ENV S3_ENDPOINT S3_ACCESS_KEY S3_SECRET_KEY S3_FORCE_PATH_STYLE
mkdir -p "$OUT"
for k in 1 2 3 4 5 6; do (timeout 6000 sh -c 'while :; do :; done' &) ; done
pass=0; fail=0
echo "script: $0; pattern=outbox-fencing; iterations=$1; load=6 busy loops; stops at first failure" >> "$OUT/summary.txt"
for i in $(seq 1 "$1"); do
  s=$(date -u +%T)
  timeout 900 npm run test:e2e -- outbox-fencing > "$OUT/run-$i.log" 2>&1
  rc=$?
  e=$(date -u +%T)
  t=$(grep -E "^Tests:" "$OUT/run-$i.log")
  echo "run $i: start=$s end=$e exit=$rc ${t:-Tests: (no Tests line)}" >> "$OUT/summary.txt"
  if [ "$rc" -eq 0 ]; then pass=$((pass+1)); else fail=$((fail+1)); break; fi
done
pkill -f "while :; do :; done"
echo "completed pass=$pass fail=$fail" >> "$OUT/summary.txt"
