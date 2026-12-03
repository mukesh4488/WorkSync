import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_PER_TASK,
  Permission,
  roleHasPermission,
  type AttachmentDto,
} from '@worksync/shared';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityService } from '../projects/activity.service';
import { toUserRef, userRefSelect } from '../projects/mappers';
import { ProjectsService } from '../projects/projects.service';
import { classifyFile, sanitizeFileName } from '../storage/file-validation';
import { StorageService } from '../storage/storage.service';

type Row = {
  id: string;
  taskId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: Date;
  uploadedBy: { id: string; name: string; email: string; avatarUrl: string | null };
};

export function toAttachmentDto(a: Row): AttachmentDto {
  return {
    id: a.id,
    taskId: a.taskId,
    fileName: a.fileName,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
    uploadedBy: toUserRef(a.uploadedBy),
    createdAt: a.createdAt.toISOString(),
  };
}

@Injectable()
export class AttachmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly projects: ProjectsService,
    private readonly activity: ActivityService,
    private readonly storage: StorageService,
  ) {}

  private async findTask(organizationId: string, taskId: string) {
    const task = await this.prisma.task.findFirst({
      where: { id: taskId, organizationId },
      include: { project: { select: { key: true, archivedAt: true } } },
    });
    if (!task) throw new NotFoundException('Task not found');
    return task;
  }

  /**
   * Stores one uploaded file. Order of checks: permission (done by the route) -> task and project
   * -> size and count -> what the file REALLY is -> storage -> database. Nothing is kept unless
   * every step succeeds.
   */
  async upload(
    ctx: OrgContext,
    taskId: string,
    file: Express.Multer.File | undefined,
  ): Promise<AttachmentDto> {
    const task = await this.findTask(ctx.organizationId, taskId);
    this.projects.assertWritable(task.project);

    if (!file)
      throw new BadRequestException('No file was uploaded. Send it in a form field named "file".');
    if (file.size === 0) throw new BadRequestException('This file is empty.');
    if (file.size > ATTACHMENT_MAX_BYTES) {
      throw new BadRequestException('This file is too large.'); // multer normally rejects earlier (413)
    }

    const existing = await this.prisma.attachment.count({ where: { taskId } });
    if (existing >= ATTACHMENT_MAX_PER_TASK) {
      throw new ConflictException(`A task can have at most ${ATTACHMENT_MAX_PER_TASK} attachments`);
    }

    // Browsers send non-English names as raw bytes that multer reads as Latin-1; undo that.
    const fileName = sanitizeFileName(Buffer.from(file.originalname, 'latin1').toString('utf8'));
    const verdict = classifyFile(fileName, file.buffer);
    if (!verdict.ok) throw new UnsupportedMediaTypeException(verdict.reason);

    // The storage key is generated: it never contains anything the user typed.
    const storageKey = `org/${ctx.organizationId}/task/${taskId}/${randomUUID()}`;
    await this.storage.put(storageKey, file.buffer, verdict.mimeType);

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const row = await tx.attachment.create({
          data: {
            organizationId: ctx.organizationId,
            taskId,
            uploadedById: ctx.userId,
            fileName,
            mimeType: verdict.mimeType,
            sizeBytes: file.size,
            storageKey,
          },
          include: { uploadedBy: { select: userRefSelect } },
        });
        await this.activity.record(
          {
            organizationId: ctx.organizationId,
            projectId: task.projectId,
            actorId: ctx.userId,
            type: 'attachment.added',
            entityType: 'task',
            entityId: taskId,
            metadata: { key: `${task.project.key}-${task.number}`, title: task.title, fileName },
          },
          tx,
        );
        return row;
      });
      return toAttachmentDto(created);
    } catch (error) {
      await this.storage.deleteMany([storageKey]); // do not leave an unreferenced file behind
      throw error;
    }
  }

  private async findAttachment(organizationId: string, taskId: string, attachmentId: string) {
    // Filtering by organization AND task: an id from elsewhere is simply "not found".
    const attachment = await this.prisma.attachment.findFirst({
      where: { id: attachmentId, taskId, organizationId },
      include: { uploadedBy: { select: userRefSelect } },
    });
    if (!attachment) throw new NotFoundException('Attachment not found');
    return attachment;
  }

  /** Any member of the organization may download. Returns the file stream plus what the route needs. */
  async download(
    organizationId: string,
    taskId: string,
    attachmentId: string,
  ): Promise<{ stream: Readable; fileName: string; mimeType: string; sizeBytes: number }> {
    const attachment = await this.findAttachment(organizationId, taskId, attachmentId);
    const file = await this.storage.get(attachment.storageKey);
    if (!file) throw new NotFoundException('The file is missing from storage');
    return {
      stream: file.stream,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    };
  }

  /** The uploader, or a project manager (and up). The database row goes first; the stored file after. */
  async remove(ctx: OrgContext, taskId: string, attachmentId: string): Promise<void> {
    const task = await this.findTask(ctx.organizationId, taskId);
    this.projects.assertWritable(task.project);
    const attachment = await this.findAttachment(ctx.organizationId, taskId, attachmentId);
    if (
      attachment.uploadedById !== ctx.userId &&
      !roleHasPermission(ctx.role, Permission.PROJECT_MANAGE)
    ) {
      throw new ForbiddenException('Only the uploader or a project manager can delete this file');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.attachment.delete({ where: { id: attachmentId } });
      await this.activity.record(
        {
          organizationId: ctx.organizationId,
          projectId: task.projectId,
          actorId: ctx.userId,
          type: 'attachment.removed',
          entityType: 'task',
          entityId: taskId,
          metadata: {
            key: `${task.project.key}-${task.number}`,
            title: task.title,
            fileName: attachment.fileName,
          },
        },
        tx,
      );
    });
    await this.storage.deleteMany([attachment.storageKey]);
  }
}
