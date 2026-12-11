\set ON_ERROR_STOP on
-- Throwaway rows in a transaction that is rolled back; worksync_test is the disposable test database.
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO outbox_events (id,"organizationId",type,payload,"dedupeKey",status,attempts,"createdAt","completedAt")
SELECT gen_random_uuid(), gen_random_uuid(), 'x', '{}'::jsonb, 'forced-'||i, 'COMPLETED', 1, now() - interval '100 days', now() - interval '40 days'
FROM generate_series(1,200) i;
\echo '=== OLD form, planner pushed to a nested loop (as happens on a table without statistics) ==='
SAVEPOINT a;
SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off;
WITH r AS (
 DELETE FROM outbox_events WHERE id IN (
  SELECT id FROM outbox_events WHERE status='COMPLETED' AND "completedAt" < now() - interval '30 days'
  LIMIT 5 FOR UPDATE SKIP LOCKED)
 AND status='COMPLETED' AND "completedAt" < now() - interval '30 days' RETURNING 1)
SELECT 'OLD form: LIMIT 5 deleted ' || count(*) || ' rows' AS result FROM r;
ROLLBACK TO a;
\echo '=== NEW form (MATERIALIZED CTE), same pushed planner settings ==='
SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off;
WITH picked AS MATERIALIZED (
  SELECT id FROM outbox_events WHERE status='COMPLETED' AND "completedAt" < now() - interval '30 days'
  LIMIT 5 FOR UPDATE SKIP LOCKED),
r AS (
 DELETE FROM outbox_events USING picked WHERE outbox_events.id = picked.id
 AND outbox_events.status='COMPLETED' AND outbox_events."completedAt" < now() - interval '30 days' RETURNING 1)
SELECT 'NEW form: LIMIT 5 deleted ' || count(*) || ' rows' AS result FROM r;
ROLLBACK TO a;
\echo '=== NEW form, every join method disabled but nested loop, plan shown ==='
SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off;
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF)
WITH picked AS MATERIALIZED (
  SELECT id FROM outbox_events WHERE status='COMPLETED' AND "completedAt" < now() - interval '30 days'
  LIMIT 5 FOR UPDATE SKIP LOCKED)
DELETE FROM outbox_events USING picked WHERE outbox_events.id = picked.id
 AND outbox_events.status='COMPLETED' AND outbox_events."completedAt" < now() - interval '30 days';
ROLLBACK;
