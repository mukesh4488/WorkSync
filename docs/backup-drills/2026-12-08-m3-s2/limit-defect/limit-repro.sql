\set ON_ERROR_STOP on
BEGIN;
SET LOCAL session_replication_role = replica;  -- rolled back below; lets the throwaway rows exist without an organization
INSERT INTO outbox_events (id,"organizationId",type,payload,"dedupeKey",status,attempts,"createdAt","completedAt")
SELECT gen_random_uuid(), gen_random_uuid(), 'x', '{}'::jsonb, 'repro-'||i, 'COMPLETED', 1, now() - interval '100 days', now() - interval '40 days'
FROM generate_series(1,12) i;
ANALYZE outbox_events;
\echo '--- A. the statement as shipped in the first S2 draft, LIMIT as a literal 5'
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF)
DELETE FROM outbox_events WHERE id IN (
  SELECT id FROM outbox_events WHERE status='COMPLETED' AND "completedAt" < now() - interval '30 days'
  LIMIT 5 FOR UPDATE SKIP LOCKED)
AND status='COMPLETED' AND "completedAt" < now() - interval '30 days';
SAVEPOINT s;
\echo '--- B. the same, prepared with parameters (what Prisma sends), generic plan forced'
PREPARE p(timestamptz,int) AS DELETE FROM outbox_events WHERE id IN (
  SELECT id FROM outbox_events WHERE status='COMPLETED' AND "completedAt" < $1
  LIMIT $2 FOR UPDATE SKIP LOCKED)
AND status='COMPLETED' AND "completedAt" < $1;
SET LOCAL plan_cache_mode = force_generic_plan;
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) EXECUTE p(now() - interval '30 days', 5);
ROLLBACK;
