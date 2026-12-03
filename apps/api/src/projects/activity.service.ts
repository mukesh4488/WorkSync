import { Injectable } from '@nestjs/common';
import { Prisma } from '@worksync/database';
import type { ActivityDto, Paginated } from '@worksync/shared';
import { PrismaService } from '../prisma/prisma.service';
import { toUserRef, userRefSelect } from './mappers';

export interface ActivityEntry {
  organizationId: string;
  projectId?: string | null;
  actorId?: string | null;
  type: string; // "task.created", "task.status_changed", ...
  entityType: string;
  entityId: string;
  metadata?: Prisma.InputJsonValue;
}

/** The project timeline ("what happened lately"). Separate from the security audit log. */
@Injectable()
export class ActivityService {
  constructor(private readonly prisma: PrismaService) {}

  /** Pass a transaction client so the entry is saved together with the change it describes. */
  async record(
    entry: ActivityEntry,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    await client.activity.create({
      data: {
        organizationId: entry.organizationId,
        projectId: entry.projectId ?? null,
        actorId: entry.actorId ?? null,
        type: entry.type,
        entityType: entry.entityType,
        entityId: entry.entityId,
        metadata: entry.metadata ?? Prisma.JsonNull,
      },
    });
  }

  async listForProject(
    organizationId: string,
    projectId: string,
    page: number,
    limit: number,
  ): Promise<Paginated<ActivityDto>> {
    const where = { organizationId, projectId };
    const [total, rows] = await Promise.all([
      this.prisma.activity.count({ where }),
      this.prisma.activity.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: { actor: { select: userRefSelect } },
      }),
    ]);
    return {
      total,
      page,
      limit,
      items: rows.map((a) => ({
        id: a.id,
        type: a.type,
        entityType: a.entityType,
        entityId: a.entityId,
        actor: a.actor ? toUserRef(a.actor) : null,
        metadata: (a.metadata as Record<string, unknown> | null) ?? null,
        createdAt: a.createdAt.toISOString(),
      })),
    };
  }
}
