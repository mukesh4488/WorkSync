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
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import {
  createDocumentCommentSchema,
  createDocumentSchema,
  listDocumentsQuerySchema,
  Permission,
  setDocumentRestrictedSchema,
  shareDocumentSchema,
  updateDocumentCommentSchema,
  updateDocumentSchema,
  type CreateDocumentCommentInput,
  type CreateDocumentInput,
  type DocumentCommentDto,
  type DocumentDto,
  type DocumentGrantDto,
  type SetDocumentRestrictedInput,
  type ShareDocumentInput,
  type UpdateDocumentCommentInput,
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
    return this.documents.list(ctx, query);
  }

  @Get(':documentId')
  async get(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ): Promise<{ document: DocumentDto }> {
    return { document: await this.documents.get(ctx, documentId) };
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
    return { versions: await this.documents.listVersions(ctx, documentId) };
  }

  @Get(':documentId/versions/:versionId')
  version(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ): Promise<{ snapshot: string }> {
    return this.documents.getVersionSnapshot(ctx, documentId, versionId);
  }

  // ------------------------------------------------------------------ Sharing

  @RequirePermission(Permission.CONTENT_WRITE)
  @Put(':documentId/restricted')
  async setRestricted(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Body(new ZodValidationPipe(setDocumentRestrictedSchema)) body: SetDocumentRestrictedInput,
    @Req() req: Request,
  ): Promise<{ document: DocumentDto }> {
    return {
      document: await this.documents.setRestricted(ctx, documentId, body.restricted, req.ip),
    };
  }

  @Get(':documentId/grants')
  async grants(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ): Promise<{ grants: DocumentGrantDto[] }> {
    return { grants: await this.documents.listGrants(ctx, documentId) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Put(':documentId/grants')
  async share(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Body(new ZodValidationPipe(shareDocumentSchema)) body: ShareDocumentInput,
    @Req() req: Request,
  ): Promise<{ grants: DocumentGrantDto[] }> {
    return { grants: await this.documents.share(ctx, documentId, body, req.ip) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Delete(':documentId/grants/:userId')
  async unshare(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: Request,
  ): Promise<{ grants: DocumentGrantDto[] }> {
    return { grants: await this.documents.unshare(ctx, documentId, userId, req.ip) };
  }

  // ----------------------------------------------------------------- Comments

  @Get(':documentId/comments')
  async comments(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ): Promise<{ comments: DocumentCommentDto[] }> {
    return { comments: await this.documents.listComments(ctx, documentId) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post(':documentId/comments')
  async addComment(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Body(new ZodValidationPipe(createDocumentCommentSchema)) body: CreateDocumentCommentInput,
  ): Promise<{ comment: DocumentCommentDto }> {
    return { comment: await this.documents.addComment(ctx, documentId, body) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @Patch(':documentId/comments/:commentId')
  async updateComment(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Body(new ZodValidationPipe(updateDocumentCommentSchema)) body: UpdateDocumentCommentInput,
  ): Promise<{ comment: DocumentCommentDto }> {
    return { comment: await this.documents.updateComment(ctx, documentId, commentId, body) };
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(204)
  @Delete(':documentId/comments/:commentId')
  async removeComment(
    @OrgCtx() ctx: OrgContext,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Param('commentId', ParseUUIDPipe) commentId: string,
  ): Promise<void> {
    await this.documents.removeComment(ctx, documentId, commentId);
  }
}
