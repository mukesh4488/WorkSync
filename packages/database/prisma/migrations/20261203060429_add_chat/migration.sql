-- CreateEnum
CREATE TYPE "ChannelType" AS ENUM ('PUBLIC', 'PRIVATE', 'DIRECT');

-- CreateEnum
CREATE TYPE "ChannelMemberRole" AS ENUM ('OWNER', 'MEMBER');

-- CreateTable
CREATE TABLE "channels" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "workspaceId" UUID,
    "type" "ChannelType" NOT NULL,
    "name" TEXT,
    "nameKey" TEXT,
    "description" TEXT,
    "dmKey" TEXT,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "channels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_members" (
    "channelId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "role" "ChannelMemberRole" NOT NULL DEFAULT 'MEMBER',
    "lastReadAt" TIMESTAMPTZ(3),
    "joinedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_members_pkey" PRIMARY KEY ("channelId","userId")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "channelId" UUID NOT NULL,
    "authorId" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "parentId" UUID,
    "editedAt" TIMESTAMPTZ(3),
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "message_mentions" (
    "messageId" UUID NOT NULL,
    "userId" UUID NOT NULL,

    CONSTRAINT "message_mentions_pkey" PRIMARY KEY ("messageId","userId")
);

-- CreateIndex
CREATE INDEX "channels_organizationId_type_idx" ON "channels"("organizationId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "channels_id_organizationId_key" ON "channels"("id", "organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "channels_workspaceId_nameKey_key" ON "channels"("workspaceId", "nameKey");

-- CreateIndex
CREATE UNIQUE INDEX "channels_organizationId_dmKey_key" ON "channels"("organizationId", "dmKey");

-- CreateIndex
CREATE INDEX "channel_members_userId_idx" ON "channel_members"("userId");

-- CreateIndex
CREATE INDEX "messages_channelId_createdAt_id_idx" ON "messages"("channelId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "messages_parentId_createdAt_idx" ON "messages"("parentId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "messages_id_channelId_key" ON "messages"("id", "channelId");

-- CreateIndex
CREATE INDEX "message_mentions_userId_idx" ON "message_mentions"("userId");

-- AddForeignKey
ALTER TABLE "channels" ADD CONSTRAINT "channels_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channels" ADD CONSTRAINT "channels_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channels" ADD CONSTRAINT "channels_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_channelId_organizationId_fkey" FOREIGN KEY ("channelId", "organizationId") REFERENCES "channels"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_parentId_channelId_fkey" FOREIGN KEY ("parentId", "channelId") REFERENCES "messages"("id", "channelId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_mentions" ADD CONSTRAINT "message_mentions_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_mentions" ADD CONSTRAINT "message_mentions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Rules Prisma cannot express, enforced by the database itself (ADR-027).
-- A direct message has a pair key and no name or workspace; a channel is the opposite.
ALTER TABLE "channels" ADD CONSTRAINT "channels_shape_check" CHECK (
  ("type" = 'DIRECT' AND "dmKey" IS NOT NULL AND "name" IS NULL AND "nameKey" IS NULL AND "workspaceId" IS NULL)
  OR
  ("type" <> 'DIRECT' AND "dmKey" IS NULL AND "name" IS NOT NULL AND "nameKey" IS NOT NULL AND "workspaceId" IS NOT NULL)
);

-- Messages are plain text of bounded size; a deleted message keeps no text.
ALTER TABLE "messages" ADD CONSTRAINT "messages_body_check" CHECK (
  char_length("body") <= 4000 AND ("deletedAt" IS NULL OR "body" = '')
);
