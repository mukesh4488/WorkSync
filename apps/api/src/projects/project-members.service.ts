import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { ProjectMemberDto } from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityService } from './activity.service';
import { toUserRef, userRefSelect } from './mappers';
import { ProjectsService } from './projects.service';

/** The project roster: who is working on the project. (Access itself comes from organization roles.) */
@Injectable()
export class ProjectMembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly projects: ProjectsService,
    private readonly activity: ActivityService,
  ) {}

  async list(organizationId: string, projectId: string): Promise<ProjectMemberDto[]> {
    await this.projects.findOrThrow(organizationId, projectId);
    const rows = await this.prisma.projectMember.findMany({
      where: { projectId },
      orderBy: { addedAt: 'asc' },
      include: { user: { select: userRefSelect } },
    });
    return rows.map((m) => ({ user: toUserRef(m.user), addedAt: m.addedAt.toISOString() }));
  }

  async add(ctx: OrgContext, projectId: string, userId: string): Promise<ProjectMemberDto[]> {
    const project = await this.projects.findOrThrow(ctx.organizationId, projectId);
    this.projects.assertWritable(project);

    // Only people who belong to this organization can join one of its projects.
    const orgMember = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: ctx.organizationId, userId } },
    });
    if (!orgMember)
      throw new BadRequestException('That person is not a member of this organization');

    const existing = await this.prisma.projectMember.findUnique({
      where: { projectId_userId: { projectId, userId } },
    });
    if (existing) throw new ConflictException('Already a member of this project');

    await this.prisma.$transaction(async (tx) => {
      await tx.projectMember.create({ data: { projectId, userId } });
      await this.activity.record(
        {
          organizationId: ctx.organizationId,
          projectId,
          actorId: ctx.userId,
          type: 'project.member_added',
          entityType: 'user',
          entityId: userId,
        },
        tx,
      );
    });
    return this.list(ctx.organizationId, projectId);
  }

  async remove(ctx: OrgContext, projectId: string, userId: string): Promise<void> {
    const project = await this.projects.findOrThrow(ctx.organizationId, projectId);
    this.projects.assertWritable(project);
    const result = await this.prisma.projectMember.deleteMany({ where: { projectId, userId } });
    if (result.count === 0) throw new NotFoundException('Member not found in this project');
    await this.activity.record({
      organizationId: ctx.organizationId,
      projectId,
      actorId: ctx.userId,
      type: 'project.member_removed',
      entityType: 'user',
      entityId: userId,
    });
  }
}
