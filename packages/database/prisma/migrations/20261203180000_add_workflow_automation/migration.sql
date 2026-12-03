-- CreateEnum
CREATE TYPE "WorkflowExecutionStatus" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "WorkflowStepStatus" AS ENUM ('SUCCEEDED', 'FAILED', 'SKIPPED');

-- CreateTable
CREATE TABLE "workflows" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "projectId" UUID,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "schemaVersion" INTEGER NOT NULL DEFAULT 1,
    "version" INTEGER NOT NULL DEFAULT 1,
    "triggerType" TEXT NOT NULL,
    "trigger" JSONB NOT NULL,
    "conditions" JSONB NOT NULL,
    "actions" JSONB NOT NULL,
    "createdById" UUID NOT NULL,
    "updatedById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "workflows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_executions" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "workflowId" UUID NOT NULL,
    "workflowName" TEXT NOT NULL,
    "workflowVersion" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "eventId" UUID NOT NULL,
    "eventType" TEXT NOT NULL,
    "context" JSONB NOT NULL,
    "status" "WorkflowExecutionStatus" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextStep" INTEGER NOT NULL DEFAULT 0,
    "depth" INTEGER NOT NULL DEFAULT 0,
    "ancestorWorkflowIds" UUID[],
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "workflow_executions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_execution_logs" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "stepIndex" INTEGER NOT NULL,
    "attempt" INTEGER NOT NULL,
    "actionType" TEXT NOT NULL,
    "status" "WorkflowStepStatus" NOT NULL,
    "targetType" TEXT,
    "targetId" UUID,
    "idempotencyKey" TEXT NOT NULL,
    "outcome" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_execution_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "workflows_organizationId_triggerType_enabled_idx" ON "workflows"("organizationId", "triggerType", "enabled");

-- CreateIndex
CREATE INDEX "workflows_organizationId_workspaceId_projectId_idx" ON "workflows"("organizationId", "workspaceId", "projectId");

-- CreateIndex
CREATE UNIQUE INDEX "workflows_id_organizationId_key" ON "workflows"("id", "organizationId");

-- CreateIndex
CREATE INDEX "workflow_executions_organizationId_workflowId_createdAt_idx" ON "workflow_executions"("organizationId", "workflowId", "createdAt");

-- CreateIndex
CREATE INDEX "workflow_executions_status_createdAt_idx" ON "workflow_executions"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_executions_workflowId_eventId_key" ON "workflow_executions"("workflowId", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_executions_id_organizationId_key" ON "workflow_executions"("id", "organizationId");

-- CreateIndex
CREATE INDEX "workflow_execution_logs_executionId_stepIndex_idx" ON "workflow_execution_logs"("executionId", "stepIndex");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_execution_logs_executionId_stepIndex_attempt_key" ON "workflow_execution_logs"("executionId", "stepIndex", "attempt");

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_workspaceId_organizationId_fkey" FOREIGN KEY ("workspaceId", "organizationId") REFERENCES "workspaces"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_executions" ADD CONSTRAINT "workflow_executions_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_executions" ADD CONSTRAINT "workflow_executions_workflowId_organizationId_fkey" FOREIGN KEY ("workflowId", "organizationId") REFERENCES "workflows"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_execution_logs" ADD CONSTRAINT "workflow_execution_logs_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_execution_logs" ADD CONSTRAINT "workflow_execution_logs_executionId_organizationId_fkey" FOREIGN KEY ("executionId", "organizationId") REFERENCES "workflow_executions"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;


-- ============================================================================================
-- Hand-written rules (ADR-031). The application checks all of these too; the database repeats
-- them so a bug, a second code path or two simultaneous requests still cannot break them.
-- ============================================================================================

-- Workflows -------------------------------------------------------------------------------

ALTER TABLE "workflows"
  ADD CONSTRAINT "workflows_name_check" CHECK (char_length(btrim("name")) BETWEEN 2 AND 100),
  ADD CONSTRAINT "workflows_description_check" CHECK ("description" IS NULL OR char_length("description") <= 500),
  ADD CONSTRAINT "workflows_versions_check" CHECK ("schemaVersion" >= 1 AND "version" >= 1),
  -- Only the approved v1 triggers. A new trigger later is one additive change to this list.
  ADD CONSTRAINT "workflows_trigger_type_check" CHECK ("triggerType" IN (
    'task.created', 'task.status_changed', 'task.assigned', 'github.pull_request.merged')),
  ADD CONSTRAINT "workflows_trigger_shape_check" CHECK (
    jsonb_typeof("trigger") = 'object' AND "trigger"->>'type' = "triggerType"),
  ADD CONSTRAINT "workflows_conditions_shape_check" CHECK (
    jsonb_typeof("conditions") = 'array' AND jsonb_array_length("conditions") <= 10),
  ADD CONSTRAINT "workflows_actions_shape_check" CHECK (
    jsonb_typeof("actions") = 'array' AND jsonb_array_length("actions") BETWEEN 1 AND 10);

-- A project-level workflow must point at a project of ITS OWN workspace and organization, and the
-- scope (organization, workspace, project) can never be changed afterwards.
CREATE FUNCTION "workflows_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW."organizationId" <> OLD."organizationId"
    OR NEW."workspaceId" <> OLD."workspaceId"
    OR NEW."projectId" IS DISTINCT FROM OLD."projectId") THEN
    RAISE EXCEPTION 'A workflow cannot change its scope' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."projectId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "projects" p
    WHERE p."id" = NEW."projectId"
      AND p."workspaceId" = NEW."workspaceId"
      AND p."organizationId" = NEW."organizationId") THEN
    RAISE EXCEPTION 'The project is not in the workflow''s workspace' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "workflows_guard" BEFORE INSERT OR UPDATE ON "workflows"
  FOR EACH ROW EXECUTE FUNCTION "workflows_guard"();

-- Executions ------------------------------------------------------------------------------

ALTER TABLE "workflow_executions"
  ADD CONSTRAINT "workflow_executions_counts_check" CHECK ("attempts" >= 0 AND "nextStep" >= 0),
  -- At most 3 workflows deep, and the recorded chain always matches the depth.
  ADD CONSTRAINT "workflow_executions_depth_check" CHECK (
    "depth" BETWEEN 0 AND 3 AND cardinality("ancestorWorkflowIds") = "depth"),
  -- A workflow can never appear in its own chain.
  ADD CONSTRAINT "workflow_executions_no_self_loop_check" CHECK (NOT ("workflowId" = ANY ("ancestorWorkflowIds"))),
  ADD CONSTRAINT "workflow_executions_definition_check" CHECK (
    jsonb_typeof("definition") = 'object'
    AND jsonb_typeof("definition"->'actions') = 'array'
    AND jsonb_array_length("definition"->'actions') BETWEEN 1 AND 10),
  ADD CONSTRAINT "workflow_executions_context_check" CHECK (jsonb_typeof("context") = 'object'),
  -- Finished means "has a finish time", and only finished runs have one.
  ADD CONSTRAINT "workflow_executions_finished_check" CHECK (
    ("status" IN ('SUCCEEDED', 'FAILED', 'SKIPPED')) = ("finishedAt" IS NOT NULL)),
  ADD CONSTRAINT "workflow_executions_failed_error_check" CHECK ("status" <> 'FAILED' OR "error" IS NOT NULL);

-- What a run IS (which workflow, which event, which definition, its place in a chain) is fixed at
-- creation. A succeeded or skipped run is final. A failed run may only be queued again (a manual
-- retry); it may not jump to another outcome.
CREATE FUNCTION "workflow_executions_guard"() RETURNS trigger AS $$
BEGIN
  IF NEW."organizationId" <> OLD."organizationId"
     OR NEW."workflowId" <> OLD."workflowId"
     OR NEW."workflowName" <> OLD."workflowName"
     OR NEW."workflowVersion" <> OLD."workflowVersion"
     OR NEW."definition" <> OLD."definition"
     OR NEW."eventId" <> OLD."eventId"
     OR NEW."eventType" <> OLD."eventType"
     OR NEW."context" <> OLD."context"
     OR NEW."depth" <> OLD."depth"
     OR NEW."ancestorWorkflowIds" <> OLD."ancestorWorkflowIds" THEN
    RAISE EXCEPTION 'The facts of a workflow execution cannot be changed' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" IN ('SUCCEEDED', 'SKIPPED') THEN
    RAISE EXCEPTION 'A finished workflow execution cannot be changed' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" = 'FAILED' AND NEW."status" NOT IN ('FAILED', 'QUEUED') THEN
    RAISE EXCEPTION 'A failed workflow execution can only be queued again' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."attempts" < OLD."attempts" THEN
    RAISE EXCEPTION 'Attempts can only go up' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "workflow_executions_guard" BEFORE UPDATE ON "workflow_executions"
  FOR EACH ROW EXECUTE FUNCTION "workflow_executions_guard"();

-- Logs ------------------------------------------------------------------------------------

ALTER TABLE "workflow_execution_logs"
  ADD CONSTRAINT "workflow_execution_logs_numbers_check" CHECK ("stepIndex" >= 0 AND "attempt" >= 1),
  ADD CONSTRAINT "workflow_execution_logs_failed_error_check" CHECK ("status" <> 'FAILED' OR "error" IS NOT NULL),
  ADD CONSTRAINT "workflow_execution_logs_key_check" CHECK ("idempotencyKey" = "executionId"::text || ':' || "stepIndex"::text);

-- An action can SUCCEED only once per run, however many times it is attempted or retried.
CREATE UNIQUE INDEX "workflow_execution_logs_one_success_idx"
  ON "workflow_execution_logs" ("executionId", "stepIndex") WHERE "status" = 'SUCCEEDED';

-- A log line must describe a real step of the definition the run was created with.
CREATE FUNCTION "workflow_execution_logs_guard"() RETURNS trigger AS $$
DECLARE
  def jsonb;
BEGIN
  SELECT "definition" INTO def FROM "workflow_executions" WHERE "id" = NEW."executionId";
  IF def IS NULL
     OR NEW."stepIndex" >= jsonb_array_length(def->'actions')
     OR def->'actions'->NEW."stepIndex"->>'type' <> NEW."actionType" THEN
    RAISE EXCEPTION 'The log line does not match a step of this execution' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "workflow_execution_logs_guard" BEFORE INSERT ON "workflow_execution_logs"
  FOR EACH ROW EXECUTE FUNCTION "workflow_execution_logs_guard"();

-- The log can be added to, never edited (deleting along with its workflow is still allowed).
CREATE FUNCTION "workflow_execution_logs_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Workflow execution logs cannot be changed' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "workflow_execution_logs_append_only" BEFORE UPDATE ON "workflow_execution_logs"
  FOR EACH ROW EXECUTE FUNCTION "workflow_execution_logs_append_only"();
