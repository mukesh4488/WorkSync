import type { PrismaClient } from '@worksync/database';
import { Permission, roleHasPermission } from '@worksync/shared';
import jwt from 'jsonwebtoken';

export interface DocumentAccess {
  documentId: string;
  organizationId: string;
  userId: string;
  userName: string;
  /** True for Viewers and for documents inside an archived project: they can look, not change. */
  readOnly: boolean;
}

/** Returns the user id inside a valid, unexpired access token, or null. */
export function verifyAccessToken(token: string, secret: string): string | null {
  try {
    const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
    return typeof payload === 'object' && typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

/**
 * The single place that decides who may open a document, and in which mode. It reads everything
 * from the database (never from anything the browser claims), and answers null for "no such
 * document" and "not yours" alike, so outsiders learn nothing.
 */
export async function resolveAccess(
  prisma: PrismaClient,
  userId: string,
  documentId: string,
): Promise<DocumentAccess | null> {
  const document = await prisma.document.findFirst({
    where: { id: documentId, deletedAt: null },
    select: { id: true, organizationId: true, project: { select: { archivedAt: true } } },
  });
  if (!document) return null;

  const membership = await prisma.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId: document.organizationId, userId } },
    select: { role: true, user: { select: { name: true, isActive: true } } },
  });
  if (!membership || !membership.user.isActive) return null;
  if (!roleHasPermission(membership.role, Permission.CONTENT_READ)) return null;

  const canWrite =
    roleHasPermission(membership.role, Permission.CONTENT_WRITE) && !document.project?.archivedAt;
  return {
    documentId: document.id,
    organizationId: document.organizationId,
    userId,
    userName: membership.user.name,
    readOnly: !canWrite,
  };
}
