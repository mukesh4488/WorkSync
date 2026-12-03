
-- CreateEnum
CREATE TYPE "SprintStatus" AS ENUM ('PLANNED', 'ACTIVE', 'COMPLETED');

-- CreateEnum
CREATE TYPE "SprintTaskOutcome" AS ENUM ('DONE', 'CARRIED_OVER', 'DROPPED');

-- CreateEnum
CREATE TYPE "SprintEventType" AS ENUM ('CREATED', 'STARTED', 'COMPLETED', 'TASK_ADDED', 'TASK_REMOVED', 'TASK_CARRIED_OVER');

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "estimate" INTEGER;

-- CreateTable
CREATE TABLE "sprints" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "goal" TEXT,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "status" "SprintStatus" NOT NULL DEFAULT 'PLANNED',
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "report" JSONB,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sprints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sprint_tasks" (
    "sprintId" UUID NOT NULL,
    "taskId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "isOpen" BOOLEAN NOT NULL DEFAULT true,
    "outcome" "SprintTaskOutcome",
    "addedById" UUID NOT NULL,
    "addedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sprint_tasks_pkey" PRIMARY KEY ("sprintId","taskId")
);

-- CreateTable
CREATE TABLE "sprint_events" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "sprintId" UUID NOT NULL,
    "type" "SprintEventType" NOT NULL,
    "taskId" UUID,
    "actorId" UUID,
    "metadata" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sprint_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sprints_organizationId_workspaceId_status_idx" ON "sprints"("organizationId", "workspaceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "sprints_id_organizationId_key" ON "sprints"("id", "organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "sprints_workspaceId_nameKey_key" ON "sprints"("workspaceId", "nameKey");

-- CreateIndex
CREATE INDEX "sprint_tasks_taskId_idx" ON "sprint_tasks"("taskId");

-- CreateIndex
CREATE INDEX "sprint_tasks_sprintId_isOpen_idx" ON "sprint_tasks"("sprintId", "isOpen");

-- CreateIndex
CREATE INDEX "sprint_events_sprintId_createdAt_idx" ON "sprint_events"("sprintId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "tasks_id_organizationId_key" ON "tasks"("id", "organizationId");

-- AddForeignKey
ALTER TABLE "sprints" ADD CONSTRAINT "sprints_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sprints" ADD CONSTRAINT "sprints_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sprints" ADD CONSTRAINT "sprints_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sprint_tasks" ADD CONSTRAINT "sprint_tasks_sprintId_organizationId_fkey" FOREIGN KEY ("sprintId", "organizationId") REFERENCES "sprints"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sprint_tasks" ADD CONSTRAINT "sprint_tasks_taskId_organizationId_fkey" FOREIGN KEY ("taskId", "organizationId") REFERENCES "tasks"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sprint_tasks" ADD CONSTRAINT "sprint_tasks_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sprint_tasks" ADD CONSTRAINT "sprint_tasks_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sprint_events" ADD CONSTRAINT "sprint_events_sprintId_organizationId_fkey" FOREIGN KEY ("sprintId", "organizationId") REFERENCES "sprints"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sprint_events" ADD CONSTRAINT "sprint_events_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sprint_events" ADD CONSTRAINT "sprint_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------
-- Hand-written rules (ADR-029). The service enforces them too, but the database is the last word,
-- so two requests at the same moment, or a bug, cannot break them.
-- ---------------------------------------------------------------------------------------------

-- A task is never sized negatively or absurdly.
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_estimate_check" CHECK ("estimate" IS NULL OR ("estimate" >= 0 AND "estimate" <= 100));

-- A sprint ends on or after the day it starts.
ALTER TABLE "sprints" ADD CONSTRAINT "sprints_dates_check" CHECK ("endDate" >= "startDate");

-- The status always matches the timestamps and the report.
ALTER TABLE "sprints" ADD CONSTRAINT "sprints_state_check" CHECK (
  ("status" = 'PLANNED'   AND "startedAt" IS NULL     AND "completedAt" IS NULL     AND "report" IS NULL) OR
  ("status" = 'ACTIVE'    AND "startedAt" IS NOT NULL AND "completedAt" IS NULL     AND "report" IS NULL) OR
  ("status" = 'COMPLETED' AND "startedAt" IS NOT NULL AND "completedAt" IS NOT NULL AND "report" IS NOT NULL)
);

-- Only ONE active sprint per workspace, even if two people press "Start" at the same moment.
CREATE UNIQUE INDEX "sprints_one_active_per_workspace" ON "sprints"("workspaceId") WHERE "status" = 'ACTIVE';

-- A task can be in only ONE open (not yet completed) sprint, even if two people add it at the same moment.
CREATE UNIQUE INDEX "sprint_tasks_one_open_per_task" ON "sprint_tasks"("taskId") WHERE "isOpen";

-- An open row has no outcome yet; a closed row always has one.
ALTER TABLE "sprint_tasks" ADD CONSTRAINT "sprint_tasks_outcome_check" CHECK (("isOpen" AND "outcome" IS NULL) OR (NOT "isOpen" AND "outcome" IS NOT NULL));

-- A completed sprint is frozen: nothing about it can be changed any more (deleting it, or its
-- workspace, organization or tasks, still works because those are deletes, not changes).
CREATE FUNCTION "sprints_freeze_completed"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'COMPLETED' THEN
    RAISE EXCEPTION 'A completed sprint cannot be changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "sprints_freeze_completed" BEFORE UPDATE ON "sprints"
  FOR EACH ROW EXECUTE FUNCTION "sprints_freeze_completed"();

-- A task row may be added only to a sprint that is not completed, only if the task is a top-level
-- task of a project in the SAME workspace as the sprint (subtasks follow their parent). A closed
-- row (the sprint was completed) can never be changed again.
CREATE FUNCTION "sprint_tasks_guard"() RETURNS trigger AS $$
DECLARE
  sprint_workspace uuid;
  sprint_status "SprintStatus";
  task_workspace uuid;
  task_parent uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."isOpen" = false THEN
      RAISE EXCEPTION 'A finished sprint entry cannot be changed' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  SELECT "workspaceId", "status" INTO sprint_workspace, sprint_status FROM "sprints" WHERE "id" = NEW."sprintId";
  IF sprint_status = 'COMPLETED' AND NEW."isOpen" THEN
    RAISE EXCEPTION 'Tasks cannot be added to a completed sprint' USING ERRCODE = 'check_violation';
  END IF;
  SELECT p."workspaceId", t."parentTaskId" INTO task_workspace, task_parent
    FROM "tasks" t JOIN "projects" p ON p."id" = t."projectId" WHERE t."id" = NEW."taskId";
  IF task_workspace IS DISTINCT FROM sprint_workspace THEN
    RAISE EXCEPTION 'The task belongs to a different workspace than the sprint' USING ERRCODE = 'check_violation';
  END IF;
  IF task_parent IS NOT NULL THEN
    RAISE EXCEPTION 'Subtasks cannot be added to a sprint on their own' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "sprint_tasks_guard" BEFORE INSERT OR UPDATE ON "sprint_tasks"
  FOR EACH ROW EXECUTE FUNCTION "sprint_tasks_guard"();

-- The history log is append-only: entries are never edited.
CREATE FUNCTION "sprint_events_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Sprint history cannot be edited' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "sprint_events_append_only" BEFORE UPDATE ON "sprint_events"
  FOR EACH ROW EXECUTE FUNCTION "sprint_events_append_only"();
