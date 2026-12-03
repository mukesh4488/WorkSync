-- CreateEnum
CREATE TYPE "GitHubEventStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'FAILED', 'IGNORED');

-- CreateEnum
CREATE TYPE "GitHubLinkKind" AS ENUM ('BRANCH', 'PULL_REQUEST', 'COMMIT');

-- CreateEnum
CREATE TYPE "PullRequestState" AS ENUM ('OPEN', 'CLOSED', 'MERGED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'DISPATCHED', 'FAILED');

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "githubMergeCompletes" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "task_history" ALTER COLUMN "actorId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "github_integrations" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "connectedById" UUID NOT NULL,
    "githubUserId" TEXT NOT NULL,
    "githubLogin" TEXT NOT NULL,
    "accessTokenEnc" TEXT NOT NULL,
    "scopes" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "github_integrations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_oauth_states" (
    "id" UUID NOT NULL,
    "stateHash" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "usedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_oauth_states_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_repositories" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "integrationId" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "githubRepoId" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "defaultBranch" TEXT NOT NULL DEFAULT 'main',
    "webhookId" TEXT,
    "webhookSecretEnc" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_events" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "repositoryId" UUID NOT NULL,
    "deliveryId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "action" TEXT,
    "payload" JSONB NOT NULL,
    "status" "GitHubEventStatus" NOT NULL DEFAULT 'RECEIVED',
    "error" TEXT,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMPTZ(3),

    CONSTRAINT "github_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "task_github_links" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "taskId" UUID NOT NULL,
    "repositoryId" UUID NOT NULL,
    "kind" "GitHubLinkKind" NOT NULL,
    "externalId" TEXT NOT NULL,
    "title" TEXT,
    "branchName" TEXT,
    "url" TEXT,
    "prState" "PullRequestState",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "task_github_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "dedupeKey" TEXT,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dispatchedAt" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "github_integrations_organizationId_key" ON "github_integrations"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "github_integrations_id_organizationId_key" ON "github_integrations"("id", "organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "github_oauth_states_stateHash_key" ON "github_oauth_states"("stateHash");

-- CreateIndex
CREATE INDEX "github_oauth_states_expiresAt_idx" ON "github_oauth_states"("expiresAt");

-- CreateIndex
CREATE INDEX "github_repositories_integrationId_idx" ON "github_repositories"("integrationId");

-- CreateIndex
CREATE UNIQUE INDEX "github_repositories_organizationId_githubRepoId_key" ON "github_repositories"("organizationId", "githubRepoId");

-- CreateIndex
CREATE UNIQUE INDEX "github_repositories_id_organizationId_key" ON "github_repositories"("id", "organizationId");

-- CreateIndex
CREATE INDEX "github_events_organizationId_receivedAt_idx" ON "github_events"("organizationId", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "github_events_repositoryId_deliveryId_key" ON "github_events"("repositoryId", "deliveryId");

-- CreateIndex
CREATE INDEX "task_github_links_repositoryId_kind_externalId_idx" ON "task_github_links"("repositoryId", "kind", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "task_github_links_taskId_repositoryId_kind_externalId_key" ON "task_github_links"("taskId", "repositoryId", "kind", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_dedupeKey_key" ON "outbox_events"("dedupeKey");

-- CreateIndex
CREATE INDEX "outbox_events_status_createdAt_idx" ON "outbox_events"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "workspaces_id_organizationId_key" ON "workspaces"("id", "organizationId");

-- AddForeignKey
ALTER TABLE "github_integrations" ADD CONSTRAINT "github_integrations_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_integrations" ADD CONSTRAINT "github_integrations_connectedById_fkey" FOREIGN KEY ("connectedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_oauth_states" ADD CONSTRAINT "github_oauth_states_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_oauth_states" ADD CONSTRAINT "github_oauth_states_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_repositories" ADD CONSTRAINT "github_repositories_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_repositories" ADD CONSTRAINT "github_repositories_integrationId_organizationId_fkey" FOREIGN KEY ("integrationId", "organizationId") REFERENCES "github_integrations"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_repositories" ADD CONSTRAINT "github_repositories_workspaceId_organizationId_fkey" FOREIGN KEY ("workspaceId", "organizationId") REFERENCES "workspaces"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_events" ADD CONSTRAINT "github_events_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_events" ADD CONSTRAINT "github_events_repositoryId_organizationId_fkey" FOREIGN KEY ("repositoryId", "organizationId") REFERENCES "github_repositories"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_github_links" ADD CONSTRAINT "task_github_links_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_github_links" ADD CONSTRAINT "task_github_links_taskId_organizationId_fkey" FOREIGN KEY ("taskId", "organizationId") REFERENCES "tasks"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_github_links" ADD CONSTRAINT "task_github_links_repositoryId_organizationId_fkey" FOREIGN KEY ("repositoryId", "organizationId") REFERENCES "github_repositories"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------
-- Rules the database itself enforces (ADR-030). Hand-written; nothing below touches existing data.
-- ---------------------------------------------------------------------------------------------

-- A link between a task and a pull request may only exist when the task's project belongs to the
-- SAME workspace the repository is attached to. (Organization equality is already forced by the
-- composite foreign keys.) A bug or a crafted payload cannot link across workspaces.
CREATE FUNCTION task_github_links_guard() RETURNS trigger AS $$
DECLARE
  task_workspace uuid;
  repo_workspace uuid;
BEGIN
  SELECT p."workspaceId" INTO task_workspace
    FROM tasks t JOIN projects p ON p.id = t."projectId" WHERE t.id = NEW."taskId";
  SELECT "workspaceId" INTO repo_workspace FROM github_repositories WHERE id = NEW."repositoryId";
  IF task_workspace IS DISTINCT FROM repo_workspace THEN
    RAISE EXCEPTION 'task and repository belong to different workspaces'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER task_github_links_guard
  BEFORE INSERT OR UPDATE OF "taskId", "repositoryId" ON task_github_links
  FOR EACH ROW EXECUTE FUNCTION task_github_links_guard();

-- A repository stays in the workspace it was attached to (moving it would silently invalidate its
-- links). Detach and attach again instead.
CREATE FUNCTION github_repositories_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId"
     OR NEW."githubRepoId" IS DISTINCT FROM OLD."githubRepoId" THEN
    RAISE EXCEPTION 'a repository cannot be moved to another workspace or repository'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER github_repositories_guard
  BEFORE UPDATE ON github_repositories
  FOR EACH ROW EXECUTE FUNCTION github_repositories_guard();

ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_attempts_check CHECK (attempts >= 0);

-- The one-time OAuth value can be used only while it is fresh and unused.
ALTER TABLE github_oauth_states
  ADD CONSTRAINT github_oauth_states_expiry_check CHECK ("expiresAt" > "createdAt");
