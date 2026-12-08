-- Before this change a handled message looked like DISPATCHED with attempts >= 1 and no error
-- (the worker wrote `attempts` before the handler and cleared `lastError` after it). Those rows
-- are the finished ones: record them as COMPLETED so recovery never considers them.
-- Rows with attempts = 0, or with an error, are left DISPATCHED: they are the ones that never
-- started or that failed, which is exactly what recovery re-queues.
UPDATE "outbox_events"
SET "status" = 'COMPLETED',
    "completedAt" = COALESCE("dispatchedAt", "createdAt")
WHERE "status" = 'DISPATCHED' AND "attempts" > 0 AND "lastError" IS NULL;
