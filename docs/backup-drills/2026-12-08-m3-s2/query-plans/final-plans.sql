\set ON_ERROR_STOP on
\timing on
SELECT clock_timestamp() - interval '30 days' AS cutoff \gset
\echo '### statistics for outbox_events:'
SELECT reltuples::bigint AS reltuples_estimate, (SELECT count(*) FROM pg_stats WHERE tablename = 'outbox_events') AS stats_rows FROM pg_class WHERE relname = 'outbox_events';
\echo '### FINAL statement, LIMIT 1000; rolled back'
BEGIN;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
WITH "picked" AS MATERIALIZED (
  SELECT "id" FROM "outbox_events"
  WHERE "status" = 'COMPLETED' AND "completedAt" < :'cutoff'::timestamptz
  LIMIT 1000 FOR UPDATE SKIP LOCKED)
DELETE FROM "outbox_events" USING "picked"
WHERE "outbox_events"."id" = "picked"."id" AND "outbox_events"."status" = 'COMPLETED'
  AND "outbox_events"."completedAt" < :'cutoff'::timestamptz;
ROLLBACK;
\echo '### rows actually removed by the final statement with LIMIT 1000 (must be exactly 1000)'
BEGIN;
WITH "picked" AS MATERIALIZED (
  SELECT "id" FROM "outbox_events" WHERE "status" = 'COMPLETED' AND "completedAt" < :'cutoff'::timestamptz
  LIMIT 1000 FOR UPDATE SKIP LOCKED),
r AS (DELETE FROM "outbox_events" USING "picked" WHERE "outbox_events"."id" = "picked"."id" AND "outbox_events"."status" = 'COMPLETED'
  AND "outbox_events"."completedAt" < :'cutoff'::timestamptz RETURNING 1)
SELECT count(*) AS removed FROM r;
ROLLBACK;
