import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@worksync/database';
import {
  canCommentOnDocument,
  canEditDocument,
  canShareDocument,
  canViewDocument,
  DOCUMENT_MAX_GRANTS,
  documentLevel,
  grantAllowedFor,
  Permission,
  roleHasPermission,
  type CreateDocumentInput,
  type CreateDocumentCommentInput,
  type DocumentAccessFacts,
  type DocumentCommentDto,
  type DocumentDto,
  type DocumentGrantDto,
  type DocumentLevel,
  type DocumentVersionDto,
  type ShareDocumentInput,
  type UpdateDocumentCommentInput,
  type ListDocumentsQuery,
  type Paginated,
  type UpdateDocumentInput,
} from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { AuditService } from '../common/audit/audit.service';
import { escapeLike } from '../common/like';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectsService } from '../projects/projects.service';
import { toUserRef, userRefSelect } from '../projects/mappers';

/** Loads, with every document, the caller's own share (if any): the facts the access rule needs. */
const includeFor = (userId: string) =>
  ({
    project: { select: { id: true, key: true, name: true, archivedAt: true } },
    createdBy: { select: userRefSelect },
    permissions: { where: { userId }, select: { level: true } },
  }) satisfies Prisma.DocumentInclude;
type DocumentRow = Prisma.DocumentGetPayload<{ include: ReturnType<typeof includeFor> }>;

const isOrgAdmin = (ctx: OrgContext) => ctx.role === 'OWNER' || ctx.role === 'ADMIN';

function factsOf(ctx: OrgContext, row: DocumentRow): DocumentAccessFacts {
  return {
    role: ctx.role,
    isAuthor: row.createdById === ctx.userId,
    restricted: row.restricted,
    grant: row.permissions[0]?.level ?? null,
    archived: row.project?.archivedAt != null,
  };
}

function toDto(ctx: OrgContext, row: DocumentRow): DocumentDto {
  const facts = factsOf(ctx, row);
  const level = documentLevel(facts);
  return {
    id: row.id,
    title: row.title,
    workspaceId: row.workspaceId,
    project: row.project
      ? { id: row.project.id, key: row.project.key, name: row.project.name }
      : null,
    readOnly: row.project?.archivedAt != null,
    restricted: row.restricted,
    // Rows the caller cannot see are never turned into a DTO (find() answers "not found").
    myLevel: level === 'NONE' ? 'VIEW' : level,
    canShare: canShareDocument(facts),
    createdBy: toUserRef(row.createdBy),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

interface Found {
  row: DocumentRow;
  facts: DocumentAccessFacts;
  level: DocumentLevel;
}

/**
 * Document records (title, where it lives, who made it). The CONTENT is edited live through the
 * collaboration server, which has its own access checks; it never goes through this service.
 * Every lookup includes the organization, so another tenant's id is simply "not found".
 */
@Injectable()
export class DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly projects: ProjectsService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Finds a document the caller may SEE. Anything else (missing, deleted, another organization's,
   * or restricted and not shared with the caller) is the same "not found", so nothing leaks.
   */
  private async find(ctx: OrgContext, documentId: string): Promise<Found> {
    const row = await this.prisma.document.findFirst({
      where: { id: documentId, organizationId: ctx.organizationId, deletedAt: null },
      include: includeFor(ctx.userId),
    });
    if (!row) throw new NotFoundException('Document not found');
    const facts = factsOf(ctx, row);
    const level = documentLevel(facts);
    if (!canViewDocument(level)) throw new NotFoundException('Document not found');
    return { row, facts, level };
  }

  /** Like find(), for changes to the document itself: the project must be active and the caller may edit. */
  private async findEditable(ctx: OrgContext, documentId: string): Promise<Found> {
    const found = await this.find(ctx, documentId);
    if (found.row.project) this.projects.assertWritable(found.row.project);
    if (!canEditDocument(found.level)) {
      throw new ForbiddenException('You can only view this document');
    }
    return found;
  }

  private async findShareable(ctx: OrgContext, documentId: string): Promise<Found> {
    const found = await this.find(ctx, documentId);
    if (found.row.project) this.projects.assertWritable(found.row.project);
    if (!canShareDocument(found.facts)) {
      throw new ForbiddenException('Only the author or an organization admin can change sharing');
    }
    return found;
  }

  async list(ctx: OrgContext, query: ListDocumentsQuery): Promise<Paginated<DocumentDto>> {
    const where: Prisma.DocumentWhereInput = {
      organizationId: ctx.organizationId,
      deletedAt: null,
      ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.q ? { title: { contains: escapeLike(query.q), mode: 'insensitive' } } : {}),
      // Restricted documents are left out (of the page AND the total) unless the caller may see them.
      ...(isOrgAdmin(ctx)
        ? {}
        : {
            OR: [
              { restricted: false },
              { createdById: ctx.userId },
              { permissions: { some: { userId: ctx.userId } } },
            ],
          }),
    };
    const [total, rows] = await Promise.all([
      this.prisma.document.count({ where }),
      this.prisma.document.findMany({
        where,
        include: includeFor(ctx.userId),
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
    ]);
    return { total, page: query.page, limit: query.limit, items: rows.map((r) => toDto(ctx, r)) };
  }

  async get(ctx: OrgContext, documentId: string): Promise<DocumentDto> {
    return toDto(ctx, (await this.find(ctx, documentId)).row);
  }

  async create(ctx: OrgContext, input: CreateDocumentInput): Promise<DocumentDto> {
    const workspace = await this.prisma.workspace.findFirst({
      where: { id: input.workspaceId, organizationId: ctx.organizationId },
      select: { id: true },
    });
    if (!workspace) throw new BadRequestException('Workspace not found');
    if (input.projectId) {
      const project = await this.prisma.project.findFirst({
        where: { id: input.projectId, organizationId: ctx.organizationId },
        select: { id: true, workspaceId: true, archivedAt: true },
      });
      if (!project || project.workspaceId !== workspace.id) {
        throw new BadRequestException('Project not found in this workspace');
      }
      this.projects.assertWritable(project);
    }
    const row = await this.prisma.document.create({
      data: {
        organizationId: ctx.organizationId,
        workspaceId: workspace.id,
        projectId: input.projectId ?? null,
        title: input.title,
        createdById: ctx.userId,
      },
      include: includeFor(ctx.userId),
    });
    return toDto(ctx, row);
  }

  async rename(
    ctx: OrgContext,
    documentId: string,
    input: UpdateDocumentInput,
  ): Promise<DocumentDto> {
    await this.findEditable(ctx, documentId);
    const row = await this.prisma.document.update({
      where: { id: documentId },
      data: { title: input.title },
      include: includeFor(ctx.userId),
    });
    return toDto(ctx, row);
  }

  /** Soft delete: hidden everywhere (and live editing is refused), but the content is kept. */
  async remove(ctx: OrgContext, documentId: string): Promise<void> {
    const { row } = await this.findEditable(ctx, documentId);
    if (
      row.createdBy.id !== ctx.userId &&
      !roleHasPermission(ctx.role, Permission.PROJECT_MANAGE)
    ) {
      throw new ForbiddenException('Only the author or a project manager can delete this document');
    }
    await this.prisma.document.update({
      where: { id: documentId },
      data: { deletedAt: new Date() },
    });
  }

  async listVersions(ctx: OrgContext, documentId: string): Promise<DocumentVersionDto[]> {
    await this.find(ctx, documentId);
    const rows = await this.prisma.documentVersion.findMany({
      where: { documentId },
      orderBy: { createdAt: 'desc' },
      include: { createdBy: { select: userRefSelect } },
    });
    return rows.map((v) => ({
      id: v.id,
      label: v.label,
      createdBy: v.createdBy ? toUserRef(v.createdBy) : null,
      createdAt: v.createdAt.toISOString(),
      sizeBytes: v.yjsSnapshot.length,
    }));
  }

  /** The saved content of one version (base64), so the editor can restore it. */
  async getVersionSnapshot(
    ctx: OrgContext,
    documentId: string,
    versionId: string,
  ): Promise<{ snapshot: string }> {
    await this.find(ctx, documentId);
    const version = await this.prisma.documentVersion.findFirst({
      where: { id: versionId, documentId },
      select: { yjsSnapshot: true },
    });
    if (!version) throw new NotFoundException('Version not found');
    return { snapshot: Buffer.from(version.yjsSnapshot).toString('base64') };
  }

  // ------------------------------------------------------------------ Sharing

  /** Switches "restricted" on or off. Only the author and organization Owners/Admins. */
  async setRestricted(
    ctx: OrgContext,
    documentId: string,
    restricted: boolean,
    ip?: string,
  ): Promise<DocumentDto> {
    const { row } = await this.findShareable(ctx, documentId);
    if (row.restricted !== restricted) {
      await this.prisma.document.update({ where: { id: documentId }, data: { restricted } });
      await this.audit.record({
        action: restricted ? 'document.restricted' : 'document.unrestricted',
        actorId: ctx.userId,
        organizationId: ctx.organizationId,
        targetType: 'document',
        targetId: documentId,
        ip,
      });
    }
    return this.get(ctx, documentId);
  }

  /** Who the document is shared with. Only people who can manage sharing may see this list. */
  async listGrants(ctx: OrgContext, documentId: string): Promise<DocumentGrantDto[]> {
    const { facts } = await this.find(ctx, documentId);
    if (!(facts.isAuthor || isOrgAdmin(ctx))) {
      throw new ForbiddenException(
        'Only the author or an organization admin can see who has access',
      );
    }
    const rows = await this.prisma.documentPermission.findMany({
      where: {
        documentId,
        user: { memberships: { some: { organizationId: ctx.organizationId } } },
      },
      orderBy: { createdAt: 'asc' },
      include: { user: { select: userRefSelect } },
    });
    return rows.map((g) => ({
      user: toUserRef(g.user),
      level: g.level,
      createdAt: g.createdAt.toISOString(),
    }));
  }

  /** Gives (or changes) one person's level. Never above their organization role. */
  async share(
    ctx: OrgContext,
    documentId: string,
    input: ShareDocumentInput,
    ip?: string,
  ): Promise<DocumentGrantDto[]> {
    const { row } = await this.findShareable(ctx, documentId);
    if (input.userId === row.createdById) {
      throw new BadRequestException('The author always has full access');
    }
    const target = await this.prisma.organizationMember.findUnique({
      where: {
        organizationId_userId: { organizationId: ctx.organizationId, userId: input.userId },
      },
      select: { role: true, user: { select: { isActive: true } } },
    });
    if (!target || !target.user.isActive) throw new NotFoundException('Member not found');
    if (target.role === 'OWNER' || target.role === 'ADMIN') {
      throw new BadRequestException(
        'Organization owners and admins can already open every document',
      );
    }
    if (!grantAllowedFor(target.role, input.level)) {
      throw new BadRequestException('This person’s role only allows viewing');
    }
    const existing = await this.prisma.documentPermission.count({ where: { documentId } });
    const already = await this.prisma.documentPermission.findUnique({
      where: { documentId_userId: { documentId, userId: input.userId } },
      select: { level: true },
    });
    if (!already && existing >= DOCUMENT_MAX_GRANTS) {
      throw new ConflictException(
        `A document can be shared with at most ${DOCUMENT_MAX_GRANTS} people`,
      );
    }
    await this.prisma.documentPermission.upsert({
      where: { documentId_userId: { documentId, userId: input.userId } },
      create: {
        documentId,
        userId: input.userId,
        level: input.level,
        grantedById: ctx.userId,
      },
      update: { level: input.level, grantedById: ctx.userId },
    });
    await this.audit.record({
      action: 'document.shared',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'document',
      targetId: documentId,
      ip,
      metadata: { userId: input.userId, level: input.level, previous: already?.level ?? null },
    });
    return this.listGrants(ctx, documentId);
  }

  async unshare(
    ctx: OrgContext,
    documentId: string,
    userId: string,
    ip?: string,
  ): Promise<DocumentGrantDto[]> {
    await this.findShareable(ctx, documentId);
    const removed = await this.prisma.documentPermission.deleteMany({
      where: { documentId, userId },
    });
    if (removed.count === 0) throw new NotFoundException('This person has no share');
    await this.audit.record({
      action: 'document.unshared',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'document',
      targetId: documentId,
      ip,
      metadata: { userId },
    });
    return this.listGrants(ctx, documentId);
  }

  // ----------------------------------------------------------------- Comments

  private toComment(
    ctx: OrgContext,
    found: Found,
    c: Prisma.DocumentCommentGetPayload<{ include: { author: { select: typeof userRefSelect } } }>,
  ): DocumentCommentDto {
    const own = c.authorId === ctx.userId;
    const mayComment = canCommentOnDocument(found.level);
    return {
      id: c.id,
      documentId: c.documentId,
      author: toUserRef(c.author),
      body: c.body,
      editedAt: c.editedAt?.toISOString() ?? null,
      resolved: c.resolvedAt != null,
      createdAt: c.createdAt.toISOString(),
      canEdit: own && mayComment,
      canDelete: (own && mayComment) || canShareDocument(found.facts),
    };
  }

  private readonly commentInclude = { author: { select: userRefSelect } } as const;

  /** Anyone who can see the document can read its comments; others get "not found". */
  async listComments(ctx: OrgContext, documentId: string): Promise<DocumentCommentDto[]> {
    const found = await this.find(ctx, documentId);
    const rows = await this.prisma.documentComment.findMany({
      where: { documentId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 500,
      include: this.commentInclude,
    });
    return rows.map((c) => this.toComment(ctx, found, c));
  }

  private async findCommentable(ctx: OrgContext, documentId: string): Promise<Found> {
    const found = await this.find(ctx, documentId);
    if (found.row.project) this.projects.assertWritable(found.row.project);
    if (!canCommentOnDocument(found.level)) {
      throw new ForbiddenException('You do not have permission to comment on this document');
    }
    return found;
  }

  async addComment(
    ctx: OrgContext,
    documentId: string,
    input: CreateDocumentCommentInput,
  ): Promise<DocumentCommentDto> {
    const found = await this.findCommentable(ctx, documentId);
    const row = await this.prisma.documentComment.create({
      data: { documentId, authorId: ctx.userId, body: input.body },
      include: this.commentInclude,
    });
    return this.toComment(ctx, found, row);
  }

  /** The comment must belong to THIS document, which the caller can see. */
  private async findComment(documentId: string, commentId: string) {
    const comment = await this.prisma.documentComment.findFirst({
      where: { id: commentId, documentId },
      include: this.commentInclude,
    });
    if (!comment) throw new NotFoundException('Comment not found');
    return comment;
  }

  async updateComment(
    ctx: OrgContext,
    documentId: string,
    commentId: string,
    input: UpdateDocumentCommentInput,
  ): Promise<DocumentCommentDto> {
    const found = await this.findCommentable(ctx, documentId);
    const comment = await this.findComment(documentId, commentId);
    if (input.body !== undefined && comment.authorId !== ctx.userId) {
      throw new ForbiddenException('Only the author can edit a comment');
    }
    const data: Prisma.DocumentCommentUpdateInput = {};
    if (input.body !== undefined && input.body !== comment.body) {
      data.body = input.body;
      data.editedAt = new Date();
    }
    if (input.resolved !== undefined) {
      data.resolvedAt = input.resolved ? (comment.resolvedAt ?? new Date()) : null;
    }
    const row = await this.prisma.documentComment.update({
      where: { id: commentId },
      data,
      include: this.commentInclude,
    });
    return this.toComment(ctx, found, row);
  }

  async removeComment(ctx: OrgContext, documentId: string, commentId: string): Promise<void> {
    const found = await this.find(ctx, documentId);
    if (found.row.project) this.projects.assertWritable(found.row.project);
    const comment = await this.findComment(documentId, commentId);
    const ownWithRights = comment.authorId === ctx.userId && canCommentOnDocument(found.level);
    if (!ownWithRights && !canShareDocument(found.facts)) {
      throw new ForbiddenException('You cannot delete this comment');
    }
    await this.prisma.documentComment.delete({ where: { id: commentId } });
  }
}
