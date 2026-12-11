\set ON_ERROR_STOP on
\echo '=== environment ==='
SELECT version();
SHOW shared_buffers; SHOW work_mem;
SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'outbox_events' ORDER BY 1;
SELECT clock_timestamp() - interval '30 days' AS cutoff \gset
\echo cutoff = :cutoff
\echo
\echo '=== Q1: the S1 dry-run count (as the service runs it) ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FILTER (WHERE "status" = 'COMPLETED' AND "completedAt" < :'cutoff'::timestamptz)::int AS eligible,
       count(*) FILTER (WHERE "status" = 'COMPLETED' AND "completedAt" IS NULL)::int AS untimed
FROM "outbox_events";
\echo
\echo '=== Q2: one delete batch, oldest first (ORDER BY completedAt, id LIMIT 1000 FOR UPDATE SKIP LOCKED); rolled back ==='
BEGIN;
EXPLAIN (ANALYZE, BUFFERS)
DELETE FROM "outbox_events" WHERE "id" IN (
  SELECT "id" FROM "outbox_events"
  WHERE "status" = 'COMPLETED' AND "completedAt" < :'cutoff'::timestamptz
  ORDER BY "completedAt", "id" LIMIT 1000 FOR UPDATE SKIP LOCKED)
AND "status" = 'COMPLETED' AND "completedAt" < :'cutoff'::timestamptz;
ROLLBACK;
\echo
\echo '=== Q3: one delete batch, any 1000 eligible rows (no ORDER BY); rolled back ==='
BEGIN;
EXPLAIN (ANALYZE, BUFFERS)
DELETE FROM "outbox_events" WHERE "id" IN (
  SELECT "id" FROM "outbox_events"
  WHERE "status" = 'COMPLETED' AND "completedAt" < :'cutoff'::timestamptz
  LIMIT 1000 FOR UPDATE SKIP LOCKED)
AND "status" = 'COMPLETED' AND "completedAt" < :'cutoff'::timestamptz;
ROLLBACK;
