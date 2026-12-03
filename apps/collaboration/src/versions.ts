import type { PrismaClient } from '@worksync/database';
import { DOCUMENT_AUTO_VERSION_MINUTES, DOCUMENT_MAX_VERSIONS } from '@worksync/shared';

/** Keeps at most DOCUMENT_MAX_VERSIONS versions: automatic ones go first, oldest first. */
export async function pruneVersions(prisma: PrismaClient, documentId: string): Promise<void> {
  const all = await prisma.documentVersion.findMany({
    where: { documentId },
    orderBy: { createdAt: 'asc' },
    select: { id: true, label: true },
  });
  const excess = all.length - DOCUMENT_MAX_VERSIONS;
  if (excess <= 0) return;
  const automatic = all.filter((v) => v.label === null);
  const manual = all.filter((v) => v.label !== null);
  const doomed = [...automatic, ...manual].slice(0, excess).map((v) => v.id);
  await prisma.documentVersion.deleteMany({ where: { id: { in: doomed } } });
}

export async function saveVersion(
  prisma: PrismaClient,
  documentId: string,
  snapshot: Uint8Array,
  options: { label?: string; userId?: string },
): Promise<string> {
  const version = await prisma.documentVersion.create({
    data: {
      documentId,
      yjsSnapshot: Buffer.from(snapshot),
      label: options.label ?? null,
      createdById: options.userId ?? null,
    },
    select: { id: true },
  });
  await pruneVersions(prisma, documentId);
  return version.id;
}

/** Saves an automatic version if the last one is old enough. Returns true when one was saved. */
export async function maybeSaveAutoVersion(
  prisma: PrismaClient,
  documentId: string,
  snapshot: Uint8Array,
  now = new Date(),
): Promise<boolean> {
  const latest = await prisma.documentVersion.findFirst({
    where: { documentId },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  const minGap = DOCUMENT_AUTO_VERSION_MINUTES * 60_000;
  if (latest && now.getTime() - latest.createdAt.getTime() < minGap) return false;
  await saveVersion(prisma, documentId, snapshot, {});
  return true;
}
