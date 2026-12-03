import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  createDocumentSchema,
  listDocumentsQuerySchema,
  Permission,
  updateDocumentSchema,
  type CreateDocumentInput,
  type DocumentDto,
  type DocumentVersionDto,
  type ListDocumentsQuery,
  type Paginated,
  type UpdateDocumentInput,
} from '@worksync/shared';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { DocumentsService } from './documents.service';

@Controller('organizations/:orgId/documents')
@UseGuards(MembershipGuard)
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Get()
  list(
    @OrgCtx() ctx: OrgContext,
    @Query(new ZodValidationPipe(listDocumentsQuerySchema)) query: ListDocumentsQuery,
  ): Promise<Paginated<DocumentDto>> {
    return this.documents.list(ctx.organizationId, query);
  }

  @Get(':documentId')
  async get(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ): Promise<{ document: DocumentDto }> {
    return { document: await this.documents.get(ctx.organizationId, documentId) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Post()
  async create(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(createDocumentSchema)) body: CreateDocumentInput,
  ): Promise<{ document: DocumentDto }> {
    return { document: await this.documents.create(ctx, body) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Patch(':documentId')
  async rename(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Body(new ZodValidationPipe(updateDocumentSchema)) body: UpdateDocumentInput,
  ): Promise<{ document: DocumentDto }> {
    return { document: await this.documents.rename(ctx, documentId, body) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(204)
  @Delete(':documentId')
  async remove(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ): Promise<void> {
    await this.documents.remove(ctx, documentId);
  }

  @Get(':documentId/versions')
  async versions(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ): Promise<{ versions: DocumentVersionDto[] }> {
    return { versions: await this.documents.listVersions(ctx.organizationId, documentId) };
  }

  @Get(':documentId/versions/:versionId')
  version(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ): Promise<{ snapshot: string }> {
    return this.documents.getVersionSnapshot(ctx.organizationId, documentId, versionId);
  }
}
