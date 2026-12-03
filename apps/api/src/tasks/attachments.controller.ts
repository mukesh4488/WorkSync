import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { ATTACHMENT_MAX_BYTES, Permission, type AttachmentDto } from '@worksync/shared';
import type { Response } from 'express';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { contentDisposition } from '../storage/file-validation';
import { AttachmentsService } from './attachments.service';

/**
 * File attachments on a task.
 *  - Upload needs `content:write`. Guards run BEFORE the upload is read, so an unauthorised
 *    request never gets its file buffered.
 *  - Download is for any member and is ALWAYS sent as a download (never displayed by the browser).
 */
@Controller('organizations/:orgId/tasks/:taskId/attachments')
@UseGuards(MembershipGuard)
export class AttachmentsController {
  constructor(private readonly attachments: AttachmentsService) {}

  @RequirePermission(Permission.CONTENT_WRITE)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post()
  @UseInterceptors(
    FileInterceptor('file', {
      // Too-large uploads are cut off while streaming (HTTP 413), not after buffering everything.
      limits: { fileSize: ATTACHMENT_MAX_BYTES, files: 1, fields: 0, parts: 2 },
    }),
  )
  async upload(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @UploadedFile() file: Express.Multer.File | undefined,
  ): Promise<{ attachment: AttachmentDto }> {
    return { attachment: await this.attachments.upload(ctx, taskId, file) };
  }

  @Get(':attachmentId/download')
  async download(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.attachments.download(ctx.organizationId, taskId, attachmentId);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Length', String(file.sizeBytes));
    res.setHeader('Content-Disposition', contentDisposition(file.fileName));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    // Belt and braces: even if something displayed the file, it could not run scripts or load anything.
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    file.stream.on('error', () => res.destroy());
    file.stream.pipe(res);
  }

  @RequirePermission(Permission.CONTENT_WRITE)
  @HttpCode(204)
  @Delete(':attachmentId')
  async remove(
    @OrgCtx() ctx: OrgContext,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
  ): Promise<void> {
    await this.attachments.remove(ctx, taskId, attachmentId);
  }
}
