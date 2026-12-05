import { Injectable } from '@nestjs/common';
import type { WorkflowDefinition } from '@worksync/shared';
import { PrismaService } from '../prisma/prisma.service';

export interface DefinitionIssue {
  path: string;
  message: string;
}

/**
 * Checks the ids inside a definition against the workflow's own scope, read-only. A person
 * to assign must be a member of the organization, a label must belong to the project (or, for a
 * workspace-level workflow, to a project of the workspace), a repository must be attached to the
 * workspace. The same rules apply again when the workflow runs.
 */
@Injectable()
export class WorkflowDefinitionChecker {
  constructor(private readonly prisma: PrismaService) {}

  async check(
    organizationId: string,
    scope: { workspaceId: string; projectId: string | null },
    definition: WorkflowDefinition,
  ): Promise<DefinitionIssue[]> {
    const issues: DefinitionIssue[] = [];
    const memberIds = new Set<string>();
    const labelIds = new Set<string>();
    const note = (set: Set<string>, id: string) => set.add(id);

    const { trigger } = definition;
    if (trigger.type === 'task.assigned' && trigger.userId) note(memberIds, trigger.userId);
    definition.conditions.forEach((c) => c.type === 'task.has_label' && note(labelIds, c.labelId));
    definition.actions.forEach((a) => {
      if (a.type === 'task.assign') note(memberIds, a.userId);
      if (a.type === 'task.add_label') note(labelIds, a.labelId);
    });

    const [members, labels, repo] = await Promise.all([
      memberIds.size
        ? this.prisma.organizationMember.findMany({
            where: { organizationId, userId: { in: [...memberIds] } },
            select: { userId: true },
          })
        : [],
      labelIds.size
        ? this.prisma.label.findMany({
            where: {
              id: { in: [...labelIds] },
              organizationId,
              project: scope.projectId
                ? { id: scope.projectId }
                : { workspaceId: scope.workspaceId, organizationId },
            },
            select: { id: true },
          })
        : [],
      trigger.type === 'github.pull_request.merged' && trigger.repositoryId
        ? this.prisma.gitHubRepository.findFirst({
            where: {
              id: trigger.repositoryId,
              organizationId,
              workspaceId: scope.workspaceId,
              isActive: true,
            },
            select: { id: true },
          })
        : true,
    ]);
    const okMembers = new Set(members.map((m) => m.userId));
    const okLabels = new Set(labels.map((l) => l.id));

    if (trigger.type === 'task.assigned' && trigger.userId && !okMembers.has(trigger.userId)) {
      issues.push({
        path: 'trigger.userId',
        message: 'This person is not a member of the organization',
      });
    }
    if (!repo) {
      issues.push({
        path: 'trigger.repositoryId',
        message: 'This repository is not attached to the workspace',
      });
    }
    definition.conditions.forEach((c, i) => {
      if (c.type === 'task.has_label' && !okLabels.has(c.labelId)) {
        issues.push({
          path: `conditions.${i}.labelId`,
          message: 'This label does not belong to the workflow’s project',
        });
      }
    });
    definition.actions.forEach((a, i) => {
      if (a.type === 'task.assign' && !okMembers.has(a.userId)) {
        issues.push({
          path: `actions.${i}.userId`,
          message: 'This person is not a member of the organization',
        });
      }
      if (a.type === 'task.add_label' && !okLabels.has(a.labelId)) {
        issues.push({
          path: `actions.${i}.labelId`,
          message: 'This label does not belong to the workflow’s project',
        });
      }
    });
    return issues;
  }
}
