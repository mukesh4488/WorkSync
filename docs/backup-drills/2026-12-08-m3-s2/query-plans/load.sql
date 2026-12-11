\timing on
SET session_replication_role = replica;  -- scratch database only: lets the one organization exist without its owner
INSERT INTO organizations (id, name, slug, "ownerId", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000001', 'plan', 'plan', gen_random_uuid(), now());
INSERT INTO organizations (id, name, slug, "ownerId", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000002', 'plan2', 'plan2', gen_random_uuid(), now());
SET session_replication_role = origin;
-- 2,400,000 rows over 60 days, oldest first (the heap order follows time, as in production)
INSERT INTO outbox_events (id, "organizationId", type, payload, "dedupeKey", status, attempts, "createdAt", "dispatchedAt", "completedAt")
SELECT gen_random_uuid(),
       CASE WHEN i % 2 = 0 THEN '00000000-0000-4000-8000-000000000001'::uuid ELSE '00000000-0000-4000-8000-000000000002'::uuid END,
       (ARRAY['github.event.received','notify.task_assigned','workflow.execution.run','notify.chat_mention'])[1 + i % 4],
       jsonb_build_object('eventId', gen_random_uuid()::text, 'note', repeat('x', 40)),
       'plan:' || i,
       CASE WHEN i % 2000 = 0 THEN 'FAILED'::"OutboxStatus"
            WHEN i > 2399900 THEN 'PENDING'::"OutboxStatus"
            WHEN i > 2399800 THEN 'PROCESSING'::"OutboxStatus"
            ELSE 'COMPLETED'::"OutboxStatus" END,
       1,
       t, t + interval '1 second',
       CASE WHEN i % 2000 = 0 OR i > 2399800 THEN NULL ELSE t + (random() * 30) * interval '1 second' END
FROM (SELECT i, now() - interval '60 days' + (i::numeric / 2400000) * interval '60 days' AS t FROM generate_series(1, 2400000) i) s;
VACUUM (ANALYZE) outbox_events;
SELECT status, count(*), count(*) FILTER (WHERE "completedAt" < now() - interval '30 days') AS older_than_30d FROM outbox_events GROUP BY 1 ORDER BY 1;
SELECT pg_size_pretty(pg_table_size('outbox_events')) AS table, pg_size_pretty(pg_indexes_size('outbox_events')) AS indexes;
