-- CreateEnum
CREATE TYPE "AiRequestKind" AS ENUM ('SUMMARY_PROJECT', 'SUMMARY_SPRINT', 'SUMMARY_TASK', 'RISK_EXPLANATION');

-- CreateEnum
CREATE TYPE "AiRequestStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'REJECTED');

-- CreateTable
CREATE TABLE "ai_requests" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "kind" "AiRequestKind" NOT NULL,
    "targetId" UUID,
    "provider" TEXT,
    "model" TEXT,
    "status" "AiRequestStatus" NOT NULL DEFAULT 'PENDING',
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "errorCode" TEXT,
    "durationMs" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ai_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_requests_userId_createdAt_idx" ON "ai_requests"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "ai_requests_organizationId_createdAt_idx" ON "ai_requests"("organizationId", "createdAt");

-- AddForeignKey
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The audit row holds metadata only. These checks keep it that way: token counts are plain
-- numbers, the error is one of a few short fixed codes (never a provider message), and a request
-- that has finished says when.
ALTER TABLE "ai_requests"
  ADD CONSTRAINT "ai_requests_tokens_check" CHECK (
    ("inputTokens" IS NULL OR "inputTokens" >= 0) AND ("outputTokens" IS NULL OR "outputTokens" >= 0)),
  ADD CONSTRAINT "ai_requests_error_code_check" CHECK (
    "errorCode" IS NULL OR "errorCode" ~ '^[a-z_]{1,40}$'),
  ADD CONSTRAINT "ai_requests_names_check" CHECK (
    ("provider" IS NULL OR char_length("provider") <= 40) AND ("model" IS NULL OR char_length("model") <= 100)),
  ADD CONSTRAINT "ai_requests_finished_check" CHECK (("status" = 'PENDING') = ("completedAt" IS NULL));
