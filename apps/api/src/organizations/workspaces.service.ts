import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type Workspace } from '@worksync/database';
import type { CreateWorkspaceInput, UpdateWorkspaceInput, WorkspaceDto } from '@worksync/shared';
import { AuditService } from '../common/audit/audit.service';
import type { OrgContext } from '../common/authenticated-request';
import { ChatEvents } from '../chat/chat-events';
import { PrismaService } from '../prisma/prisma.service';
import { randomSuffix, slugify } from './slug.util';

function toDto(ws: Workspace): WorkspaceDto {
  return {
    id: ws.id,
    name: ws.name,
    slug: ws.slug,
    description: ws.description,
    createdAt: ws.createdAt.toISOString(),
  };
}

@Injectable()
export class WorkspacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly chatEvents: ChatEvents,
  ) {}

  async list(organizationId: string): Promise<WorkspaceDto[]> {
    const items = await this.prisma.workspace.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'asc' },
    });
    return items.map(toDto);
  }

  /** Always filtered by organization, so a workspace id from another organization is simply "not found". */
  private async findInOrg(organizationId: string, workspaceId: string): Promise<Workspace> {
    const ws = await this.prisma.workspace.findFirst({
      where: { id: workspaceId, organizationId },
    });
    if (!ws) throw new NotFoundException('Workspace not found');
    return ws;
  }

  async get(organizationId: string, workspaceId: string): Promise<WorkspaceDto> {
    return toDto(await this.findInOrg(organizationId, workspaceId));
  }

  async create(ctx: OrgContext, input: CreateWorkspaceInput, ip?: string): Promise<WorkspaceDto> {
    const base = slugify(input.name, 'workspace');
    for (let attempt = 0; attempt < 5; attempt++) {
      const slug = attempt === 0 ? base : `${base}-${randomSuffix()}`;
      try {
        const ws = await this.prisma.workspace.create({
          data: {
            organizationId: ctx.organizationId,
            name: input.name,
            slug,
            description: input.description || null,
          },
        });
        await this.audit.record({
          action: 'workspace.created',
          actorId: ctx.userId,
          organizationId: ctx.organizationId,
          targetType: 'workspace',
          targetId: ws.id,
          ip,
        });
        return toDto(ws);
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
          continue;
        throw error;
      }
    }
    throw new ConflictException(
      'Could not generate a unique workspace address. Try a different name.',
    );
  }

  async update(
    ctx: OrgContext,
    workspaceId: string,
    input: UpdateWorkspaceInput,
    ip?: string,
  ): Promise<WorkspaceDto> {
    await this.findInOrg(ctx.organizationId, workspaceId);
    const ws = await this.prisma.workspace.update({
      where: { id: workspaceId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description || null } : {}),
      },
    });
    await this.audit.record({
      action: 'workspace.updated',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'workspace',
      targetId: ws.id,
      ip,
    });
    return toDto(ws);
  }

  /** An organization must always keep at least one workspace. */
  async remove(ctx: OrgContext, workspaceId: string, ip?: string): Promise<void> {
    const ws = await this.findInOrg(ctx.organizationId, workspaceId);
    const count = await this.prisma.workspace.count({
      where: { organizationId: ctx.organizationId },
    });
    if (count <= 1) {
      throw new ConflictException('An organization must keep at least one workspace');
    }
    // Its channels disappear with it (database cascade): remember them to close their live rooms.
    const channels = await this.prisma.channel.findMany({
      where: { workspaceId: ws.id },
      select: { id: true, type: true },
    });
    await this.prisma.workspace.delete({ where: { id: ws.id } });
    await this.chatEvents.channelsRemoved(ctx.organizationId, channels);
    await this.audit.record({
      action: 'workspace.deleted',
      actorId: ctx.userId,
      organizationId: ctx.organizationId,
      targetType: 'workspace',
      targetId: ws.id,
      ip,
      metadata: { name: ws.name },
    });
  }
}
