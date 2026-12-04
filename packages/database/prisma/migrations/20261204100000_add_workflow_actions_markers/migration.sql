-- CreateEnum
CREATE TYPE "CommentSource" AS ENUM ('USER', 'WORKFLOW');

-- AlterTable
ALTER TABLE "task_comments" ADD COLUMN     "automationKey" TEXT,
ADD COLUMN     "source" "CommentSource" NOT NULL DEFAULT 'USER',
ADD COLUMN     "workflowExecutionId" UUID,
ADD COLUMN     "workflowId" UUID,
ALTER COLUMN "authorId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "task_history" ADD COLUMN     "workflowExecutionId" UUID,
ADD COLUMN     "workflowId" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "task_comments_automationKey_key" ON "task_comments"("automationKey");


-- ------------------------------------------------------------------------------------------------
-- Workflow actions (Phase 10, slice 5): rules the database keeps by itself.
-- ------------------------------------------------------------------------------------------------

-- A comment is EITHER a person's (has an author, nothing automatic) OR a workflow's (no author, and it
-- names the workflow, the run and its unique automation key).
ALTER TABLE "task_comments"
  ADD CONSTRAINT "task_comments_source_check" CHECK (
    ("source" = 'USER'
       AND "authorId" IS NOT NULL AND "automationKey" IS NULL
       AND "workflowId" IS NULL AND "workflowExecutionId" IS NULL)
    OR
    ("source" = 'WORKFLOW'
       AND "authorId" IS NULL AND "automationKey" IS NOT NULL
       AND "workflowId" IS NOT NULL AND "workflowExecutionId" IS NOT NULL)
  );

-- A history line is a person's, the system's, or a workflow's (which names workflow and run, never a person).
ALTER TABLE "task_history"
  ADD CONSTRAINT "task_history_workflow_check" CHECK (
    ("workflowId" IS NULL) = ("workflowExecutionId" IS NULL)
    AND ("workflowId" IS NULL OR "actorId" IS NULL)
  );

-- A comment belongs to a task of its own organization. An automatic one must also come from a real
-- run of that organization: the run's workflow, the run's task and its step key have to agree.
CREATE FUNCTION "task_comments_guard"() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "tasks" WHERE "id" = NEW."taskId" AND "organizationId" = NEW."organizationId") THEN
    RAISE EXCEPTION 'The comment is not on a task of its organization' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."source" = 'WORKFLOW' AND NOT EXISTS (
       SELECT 1 FROM "workflow_executions" e
       WHERE e."id" = NEW."workflowExecutionId"
         AND e."organizationId" = NEW."organizationId"
         AND e."workflowId" = NEW."workflowId"
         AND e."context"->>'taskId' = NEW."taskId"::text
         AND NEW."automationKey" ~ ('^' || e."id"::text || ':[0-9]+$')) THEN
    RAISE EXCEPTION 'The automatic comment does not match a workflow run on this task' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "task_comments_guard" BEFORE INSERT ON "task_comments"
  FOR EACH ROW EXECUTE FUNCTION "task_comments_guard"();

-- Who wrote a comment can never change afterwards (the text may be edited by its author, as before).
CREATE FUNCTION "task_comments_author_immutable"() RETURNS trigger AS $$
BEGIN
  IF NEW."source" <> OLD."source"
     OR NEW."authorId" IS DISTINCT FROM OLD."authorId"
     OR NEW."automationKey" IS DISTINCT FROM OLD."automationKey"
     OR NEW."workflowId" IS DISTINCT FROM OLD."workflowId"
     OR NEW."workflowExecutionId" IS DISTINCT FROM OLD."workflowExecutionId"
     OR NEW."taskId" <> OLD."taskId" THEN
    RAISE EXCEPTION 'Who wrote a comment, and where, cannot be changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "task_comments_author_immutable" BEFORE UPDATE ON "task_comments"
  FOR EACH ROW EXECUTE FUNCTION "task_comments_author_immutable"();

-- A history line that names a workflow run must come from a real run of the same organization,
-- of that workflow, on that task.
CREATE FUNCTION "task_history_guard"() RETURNS trigger AS $$
BEGIN
  IF NEW."workflowExecutionId" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "workflow_executions" e
       WHERE e."id" = NEW."workflowExecutionId"
         AND e."organizationId" = NEW."organizationId"
         AND e."workflowId" = NEW."workflowId"
         AND e."context"->>'taskId' = NEW."taskId"::text) THEN
    RAISE EXCEPTION 'The history line does not match a workflow run on this task' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "task_history_guard" BEFORE INSERT ON "task_history"
  FOR EACH ROW EXECUTE FUNCTION "task_history_guard"();
