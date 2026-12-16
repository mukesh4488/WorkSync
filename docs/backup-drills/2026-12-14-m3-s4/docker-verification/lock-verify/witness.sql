-- A third, separate container watches the database every ~5 ms. Per sample (one statement): how many backends are
-- executing the retention DELETE, how many of those do NOT hold the shared maintenance key, and whether a backup's
-- lock session ('worksync-backup-lock') holds the key. The key is hashed in the database, as everywhere.
SELECT
  (SELECT count(*) FROM pg_stat_activity a WHERE a.pid <> pg_backend_pid() AND a.state = 'active' AND a.query LIKE '%DELETE FROM "outbox_events"%') AS del_active,
  (SELECT count(*) FROM pg_stat_activity a WHERE a.pid <> pg_backend_pid() AND a.state = 'active' AND a.query LIKE '%DELETE FROM "outbox_events"%'
     AND NOT EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory' AND l.granted
                     AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('worksync:maintenance', 0))) AS del_no_key,
  (SELECT count(*) FROM pg_locks l JOIN pg_stat_activity b ON b.pid = l.pid
     WHERE b.application_name = 'worksync-backup-lock' AND l.locktype = 'advisory' AND l.granted
       AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('worksync:maintenance', 0)) AS bk_holds
\watch 0.005
