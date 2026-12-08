-- Durable processing state for outbox messages (ADR-040).
-- PROCESSING: a worker holds a lease and is running the handler. COMPLETED: the handler finished.
-- (A new enum value cannot be used in the transaction that adds it; the backfill is the next migration.)
ALTER TYPE "OutboxStatus" ADD VALUE 'PROCESSING';
ALTER TYPE "OutboxStatus" ADD VALUE 'COMPLETED';

-- AlterTable
ALTER TABLE "outbox_events" ADD COLUMN     "lockedBy" TEXT,
ADD COLUMN     "leaseUntil" TIMESTAMPTZ(3),
ADD COLUMN     "completedAt" TIMESTAMPTZ(3);
