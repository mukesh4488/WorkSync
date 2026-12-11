\timing on
\echo '--- write path: 100,000 completion-style updates (status + completedAt), rolled back'
BEGIN;
UPDATE outbox_events SET status = 'COMPLETED', "completedAt" = clock_timestamp()
 WHERE id IN (SELECT id FROM outbox_events WHERE status = 'COMPLETED' ORDER BY "createdAt" DESC LIMIT 100000);
ROLLBACK;
