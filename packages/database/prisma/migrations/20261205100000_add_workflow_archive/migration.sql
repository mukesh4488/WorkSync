-- AlterTable
ALTER TABLE "workflows" ADD COLUMN     "archivedAt" TIMESTAMPTZ(3),
ADD COLUMN     "archivedById" UUID;

-- An archived workflow is always switched off, and records who archived it.
ALTER TABLE "workflows"
  ADD CONSTRAINT "workflows_archive_check" CHECK (
    ("archivedAt" IS NULL AND "archivedById" IS NULL)
    OR ("archivedAt" IS NOT NULL AND "archivedById" IS NOT NULL AND "enabled" = false));

-- Archiving is one-way: once archived, a workflow cannot be edited, enabled or restored.
-- (Its execution history stays; nothing is deleted.)
CREATE OR REPLACE FUNCTION "workflows_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."archivedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'An archived workflow cannot be changed' USING ERRCODE = 'check_violation';
  END IF;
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
