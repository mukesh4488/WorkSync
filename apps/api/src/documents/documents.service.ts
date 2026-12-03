import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@worksync/database';
import {
  Permission,
  roleHasPermission,
  type CreateDocumentInput,
  type DocumentDto,
  type DocumentVersionDto,
  type ListDocumentsQuery,
  type Paginated,
  type UpdateDocumentInput,
} from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { escapeLike } from '../common/like';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectsService } from '../projects/projects.service';
import { toUserRef, userRefSelect } from '../projects/mappers';

const documentInclude = {
  project: { select: { id: true, key: true, name: true, archivedAt: true } },
  createdBy: { select: userRefSelect },
} satisfies Prisma.DocumentInclude;
type DocumentRow = Prisma.DocumentGetPayload<{ include: typeof documentInclude }>;

function toDto(row: DocumentRow): DocumentDto {
  return {
    id: row.id,
    title: row.title,
    workspaceId: row.workspaceId,
    project: row.project
      ? { id: row.project.id, key: row.project.key, name: row.project.name }
      : null,
    readOnly: row.project?.archivedAt != null,
    createdBy: toUserRef(row.createdBy),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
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
  ) {}

  private async find(organizationId: string, documentId: string): Promise<DocumentRow> {
    const row = await this.prisma.document.findFirst({
      where: { id: documentId, organizationId, deletedAt: null },
      include: documentInclude,
    });
    if (!row) throw new NotFoundException('Document not found');
    return row;
  }

  private async findWritable(organizationId: string, documentId: string): Promise<DocumentRow> {
    const row = await this.find(organizationId, documentId);
    if (row.project) this.projects.assertWritable(row.project);
    return row;
  }

  async list(organizationId: string, query: ListDocumentsQuery): Promise<Paginated<DocumentDto>> {
    const where: Prisma.DocumentWhereInput = {
      organizationId,
      deletedAt: null,
      ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.q ? { title: { contains: escapeLike(query.q), mode: 'insensitive' } } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.document.count({ where }),
      this.prisma.document.findMany({
        where,
        include: documentInclude,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
    ]);
    return { total, page: query.page, limit: query.limit, items: rows.map(toDto) };
  }

  async get(organizationId: string, documentId: string): Promise<DocumentDto> {
    return toDto(await this.find(organizationId, documentId));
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
      include: documentInclude,
    });
    return toDto(row);
  }

  async rename(
    ctx: OrgContext,
    documentId: string,
    input: UpdateDocumentInput,
  ): Promise<DocumentDto> {
    await this.findWritable(ctx.organizationId, documentId);
    const row = await this.prisma.document.update({
      where: { id: documentId },
      data: { title: input.title },
      include: documentInclude,
    });
    return toDto(row);
  }

  /** Soft delete: hidden everywhere (and live editing is refused), but the content is kept. */
  async remove(ctx: OrgContext, documentId: string): Promise<void> {
    const row = await this.findWritable(ctx.organizationId, documentId);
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

  async listVersions(organizationId: string, documentId: string): Promise<DocumentVersionDto[]> {
    await this.find(organizationId, documentId);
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
    organizationId: string,
    documentId: string,
    versionId: string,
  ): Promise<{ snapshot: string }> {
    await this.find(organizationId, documentId);
    const version = await this.prisma.documentVersion.findFirst({
      where: { id: versionId, documentId },
      select: { yjsSnapshot: true },
    });
    if (!version) throw new NotFoundException('Version not found');
    return { snapshot: Buffer.from(version.yjsSnapshot).toString('base64') };
  }
}
