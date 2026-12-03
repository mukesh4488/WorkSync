import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type Label } from '@worksync/database';
import type { CreateLabelInput, LabelDto, UpdateLabelInput } from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectsService } from './projects.service';

export function toLabelDto(label: Label): LabelDto {
  return { id: label.id, projectId: label.projectId, name: label.name, color: label.color };
}

/** Labels belong to one project, so a label can never be used on another project's tasks. */
@Injectable()
export class LabelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly projects: ProjectsService,
  ) {}

  async list(organizationId: string, projectId: string): Promise<LabelDto[]> {
    await this.projects.findOrThrow(organizationId, projectId);
    const labels = await this.prisma.label.findMany({
      where: { projectId },
      orderBy: { name: 'asc' },
    });
    return labels.map(toLabelDto);
  }

  async create(ctx: OrgContext, projectId: string, input: CreateLabelInput): Promise<LabelDto> {
    const project = await this.projects.findOrThrow(ctx.organizationId, projectId);
    this.projects.assertWritable(project);
    try {
      const label = await this.prisma.label.create({
        data: {
          organizationId: ctx.organizationId,
          projectId,
          name: input.name,
          color: input.color.toLowerCase(),
        },
      });
      return toLabelDto(label);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('A label with this name already exists in the project');
      }
      throw error;
    }
  }

  private async findInProject(ctx: OrgContext, projectId: string, labelId: string): Promise<Label> {
    const label = await this.prisma.label.findFirst({
      where: { id: labelId, projectId, organizationId: ctx.organizationId },
    });
    if (!label) throw new NotFoundException('Label not found');
    return label;
  }

  async update(
    ctx: OrgContext,
    projectId: string,
    labelId: string,
    input: UpdateLabelInput,
  ): Promise<LabelDto> {
    const project = await this.projects.findOrThrow(ctx.organizationId, projectId);
    this.projects.assertWritable(project);
    await this.findInProject(ctx, projectId, labelId);
    try {
      const label = await this.prisma.label.update({
        where: { id: labelId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.color !== undefined ? { color: input.color.toLowerCase() } : {}),
        },
      });
      return toLabelDto(label);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('A label with this name already exists in the project');
      }
      throw error;
    }
  }

  /** Removing a label also removes it from every task that used it (database cascade). */
  async remove(ctx: OrgContext, projectId: string, labelId: string): Promise<void> {
    const project = await this.projects.findOrThrow(ctx.organizationId, projectId);
    this.projects.assertWritable(project);
    await this.findInProject(ctx, projectId, labelId);
    await this.prisma.label.delete({ where: { id: labelId } });
  }
}
