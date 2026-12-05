import { Injectable, NotFoundException } from '@nestjs/common';
import {
  parseWorkflowDefinition,
  taskEventPayloadSchemaV1,
  workflowCoversProject,
  workflowDefinitionSchemaV1,
  type DryRunResultDto,
  type DryRunWorkflowInput,
  type WorkflowDefinition,
} from '@worksync/shared';
import type { OrgContext } from '../common/authenticated-request';
import { PrismaService } from '../prisma/prisma.service';
import { evaluateConditions, type TaskFacts } from './conditions';
import { WorkflowDefinitionChecker, type DefinitionIssue } from './definition-checks';
import { triggerFitsEvent } from './trigger-match';

const NOTHING_CHANGED = 'Nothing was changed, queued, logged or audited.';

/**
 * "What would this workflow do for this task?" It only READS: no execution, outbox message, log,
 * audit entry, task change or notification is ever written, and no action handler is called.
 */
@Injectable()
export class WorkflowDryRun {
  constructor(
    private readonly prisma: PrismaService,
    private readonly checker: WorkflowDefinitionChecker,
  ) {}

  async run(ctx: OrgContext, input: DryRunWorkflowInput): Promise<DryRunResultDto> {
    const { organizationId } = ctx;
    const notes = [NOTHING_CHANGED];
    const result: DryRunResultDto = {
      dryRun: true,
      outcome: 'incomplete',
      issues: [],
      scope: null,
      trigger: { result: 'not_checked', message: 'Not checked' },
      conditions: [],
      actions: [],
      notes,
    };

    // 1. Which definition, and in which scope?
    let scope: { workspaceId: string; projectId: string | null };
    let raw: { trigger: unknown; conditions: unknown; actions: unknown };
    if (input.workflowId) {
      const w = await this.prisma.workflow.findFirst({
        where: { id: input.workflowId, organizationId },
      });
      if (!w) throw new NotFoundException('Workflow not found');
      scope = { workspaceId: w.workspaceId, projectId: w.projectId };
      raw = { trigger: w.trigger, conditions: w.conditions, actions: w.actions };
      if (w.archivedAt) notes.push('This workflow is archived, so it would not run.');
      else if (!w.enabled) notes.push('This workflow is switched off, so it would not run.');
      const stored = parseWorkflowDefinition(w.schemaVersion, raw);
      if (!stored.ok) return this.invalid(result, [{ path: '', message: stored.error }]);
    } else {
      const d = input.definition!;
      scope = { workspaceId: d.workspaceId, projectId: d.projectId ?? null };
      raw = { trigger: d.trigger, conditions: d.conditions ?? [], actions: d.actions };
      const workspace = await this.prisma.workspace.findFirst({
        where: { id: scope.workspaceId, organizationId },
        select: { id: true },
      });
      if (!workspace) {
        return this.invalid(result, [{ path: 'workspaceId', message: 'Workspace not found' }]);
      }
      if (scope.projectId) {
        const project = await this.prisma.project.findFirst({
          where: { id: scope.projectId, organizationId, workspaceId: scope.workspaceId },
          select: { id: true },
        });
        if (!project) {
          return this.invalid(result, [{ path: 'projectId', message: 'Project not found' }]);
        }
      }
    }

    // 2. Is the definition valid?
    const parsed = workflowDefinitionSchemaV1.safeParse(raw);
    if (!parsed.success) {
      return this.invalid(
        result,
        parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    const definition = parsed.data;
    const issues = await this.checker.check(organizationId, scope, definition);
    if (issues.length) return this.invalid(result, issues);

    // 3. The task (read only), the trigger and the conditions.
    let facts: (TaskFacts & { assigneeIds: string[] }) | null = null;
    let blocked = false;
    let task: Awaited<ReturnType<WorkflowDryRun['loadTask']>> = null;
    if (input.taskId) {
      task = await this.loadTask(organizationId, input.taskId);
      if (!task) throw new NotFoundException('Task not found');
      const covered = workflowCoversProject(scope, {
        id: task.projectId,
        workspaceId: task.project.workspaceId,
      });
      result.scope = covered
        ? { ok: true, message: 'The task is inside the workflow’s scope' }
        : { ok: false, message: 'The task is outside the workflow’s scope' };
      if (!covered) blocked = true;
      if (covered && task.project.archivedAt) {
        notes.push('The project is archived, so the workflow would not run.');
        blocked = true;
      }
      facts = {
        status: task.status,
        priority: task.priority,
        labelIds: task.labels.map((l) => l.labelId),
        assigneeCount: task.assignees.length,
        assigneeIds: task.assignees.map((a) => a.userId),
      };
    } else {
      notes.push('No task was given, so the scope and conditions were not checked.');
    }
    if (input.workflowId && notes.some((n) => /archived, so it|switched off, so it/.test(n))) {
      blocked = true;
    }

    result.trigger = this.matchTrigger(definition, input, task);
    if (result.trigger.result === 'no_match') blocked = true;

    let conditionFailed = false;
    result.conditions = definition.conditions.map((c) => {
      if (!facts) return { type: c.type, passed: null, message: 'Not checked (no task given)' };
      const passed = evaluateConditions([c], facts).ok;
      if (!passed) conditionFailed = true;
      return {
        type: c.type,
        passed,
        message: passed ? 'The task meets this condition' : 'The task does not meet this condition',
      };
    });
    if (conditionFailed) blocked = true;

    // 4. What each action would do to the task as it is right now (steps are not simulated).
    result.actions = definition.actions.map((a, step) => {
      const view = (summary: string, wouldChange: boolean | null) => ({
        step,
        type: a.type,
        summary,
        wouldChange,
      });
      switch (a.type) {
        case 'task.set_status':
          return view(`Set the status to ${a.status}`, facts ? facts.status !== a.status : null);
        case 'task.set_priority':
          return view(
            `Set the priority to ${a.priority}`,
            facts ? facts.priority !== a.priority : null,
          );
        case 'task.assign':
          return view(
            'Assign the chosen person',
            facts ? !facts.assigneeIds.includes(a.userId) : null,
          );
        case 'task.add_label':
          return view('Add the chosen label', facts ? !facts.labelIds.includes(a.labelId) : null);
        case 'task.add_comment':
          return view('Post an automatic comment', facts ? true : null);
      }
    });
    notes.push(
      'Actions are listed as they would apply to the task today; later steps are not simulated.',
    );

    if (blocked) result.outcome = 'would_not_run';
    else if (!facts || result.trigger.result === 'not_checked') result.outcome = 'incomplete';
    else result.outcome = 'would_run';
    return result;
  }

  private invalid(result: DryRunResultDto, issues: DefinitionIssue[]): DryRunResultDto {
    return { ...result, outcome: 'invalid', issues };
  }

  private loadTask(organizationId: string, taskId: string) {
    return this.prisma.task.findFirst({
      where: { id: taskId, organizationId },
      select: {
        id: true,
        projectId: true,
        status: true,
        priority: true,
        project: { select: { workspaceId: true, archivedAt: true } },
        labels: { select: { labelId: true } },
        assignees: { select: { userId: true } },
      },
    });
  }

  private matchTrigger(
    definition: WorkflowDefinition,
    input: DryRunWorkflowInput,
    task: { id: string; projectId: string; project: { workspaceId: string } } | null,
  ): DryRunResultDto['trigger'] {
    const t = definition.trigger;
    if (t.type === 'github.pull_request.merged') {
      // A merge is never simulated. Without a repository filter any merged pull request that is
      // linked to the task would start it; with one, the repository is not checked here.
      return t.repositoryId === undefined
        ? {
            result: 'match',
            message: 'Starts when a pull request linked to the task is merged (not simulated)',
          }
        : {
            result: 'not_checked',
            message: 'The chosen repository is not checked by a dry run (merges are not simulated)',
          };
    }
    const sample = input.event;
    const noOptions =
      t.type === 'task.created' ||
      (t.type === 'task.status_changed' && t.from === undefined && t.to === undefined) ||
      (t.type === 'task.assigned' && t.userId === undefined);
    if (noOptions) {
      return { result: 'match', message: 'This trigger fires for any matching change' };
    }
    if (!task) {
      return {
        result: 'not_checked',
        message: 'Give a task and a sample change to check this trigger',
      };
    }
    const base = {
      version: 1 as const,
      organizationId: '00000000-0000-4000-8000-000000000000',
      workspaceId: task.project.workspaceId,
      projectId: task.projectId,
      taskId: task.id,
      actor: { kind: 'system' as const, source: 'dry-run' },
      chain: { depth: 0, ancestorWorkflowIds: [] },
    };
    const candidate =
      t.type === 'task.status_changed' && sample?.from && sample.to
        ? { ...base, event: 'task.status_changed', from: sample.from, to: sample.to }
        : t.type === 'task.assigned' && sample?.userId
          ? { ...base, event: 'task.assigned', userId: sample.userId }
          : null;
    const event = candidate && taskEventPayloadSchemaV1.safeParse(candidate);
    if (!event?.success) {
      return {
        result: 'not_checked',
        message:
          t.type === 'task.status_changed'
            ? 'Give the "from" and "to" statuses of a sample change'
            : 'Give the person of a sample assignment',
      };
    }
    return triggerFitsEvent(t, event.data)
      ? { result: 'match', message: 'The sample change would start this workflow' }
      : { result: 'no_match', message: 'The sample change would not start this workflow' };
  }
}
