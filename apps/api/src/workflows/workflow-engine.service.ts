import { Injectable, Logger } from '@nestjs/common';
import type { Prisma, Workflow } from '@worksync/database';
import {
  canChainWorkflow,
  parseWorkflowDefinition,
  taskEventPayloadSchemaV1,
  type TaskEventPayload,
} from '@worksync/shared';
import { UnrecoverableError } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { LeaseLostError, type OutboxMessage } from '../queue/outbox-handlers';
import { OutboxService } from '../queue/outbox.service';
import { WORKFLOW_EXECUTION_RUN, type WorkflowExecutionRunPayload } from './workflow-constants';
import { triggerFitsEvent } from './trigger-match';

const MAX_ERROR_LENGTH = 500;

export type SkipReason = 'broken_definition' | 'trigger_options' | 'too_deep' | 'repeats';

/** What one event led to. Used by tests and logs; the real record is the execution rows. */
export interface EngineResult {
  /** Executions created by THIS call (a repeated delivery creates none). */
  queued: string[];
  /** Workflows that matched but already had an execution for this event. */
  alreadyQueued: string[];
  skipped: { workflowId: string; reason: SkipReason }[];
  failed: { workflowId: string; error: string }[];
  /** Why nothing was looked at: the project is gone or archived. */
  ignored?: 'project_missing' | 'project_archived';
}

const describe = (error: unknown) =>
  (error instanceof Error ? error.message : 'Unknown error').slice(0, MAX_ERROR_LENGTH);

/**
 * Turns one task event into one queued execution per matching workflow (ADR-031).
 *
 * Safe to run again for the same outbox message ("at least once" delivery): an execution is
 * identified by (workflow, event) in the database, so a repeat finds the rows already there and
 * queues nothing new. Each workflow is handled on its own, in its own transaction, so one that
 * cannot be queued never stops the others; if any failed, the message is retried afterwards and
 * only the missing ones are created.
 */
@Injectable()
export class WorkflowEngine {
  private readonly log = new Logger(WorkflowEngine.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  async handleEvent(message: OutboxMessage): Promise<EngineResult> {
    const parsed = taskEventPayloadSchemaV1.safeParse(message.payload);
    // A message that can never be understood is not retried.
    if (!parsed.success) throw new UnrecoverableError('Not a valid task event');
    const event = parsed.data;
    if (event.organizationId !== message.organizationId) {
      throw new UnrecoverableError('Event organization does not match its outbox message');
    }

    const result: EngineResult = { queued: [], alreadyQueued: [], skipped: [], failed: [] };

    // The database, not the message, says which workspace the project is in.
    const project = await this.prisma.project.findFirst({
      where: { id: event.projectId, organizationId: message.organizationId },
      select: { id: true, workspaceId: true, archivedAt: true },
    });
    if (!project) return { ...result, ignored: 'project_missing' };
    if (project.workspaceId !== event.workspaceId) {
      throw new UnrecoverableError('Event workspace does not match its project');
    }
    if (project.archivedAt) return { ...result, ignored: 'project_archived' };

    const workflows = await this.matchingWorkflows(message.organizationId, event);
    for (const workflow of workflows) {
      await this.consider(workflow, message, event, result);
    }

    if (result.failed.length) {
      // Others are already queued; a retry only creates what is still missing.
      throw new Error(
        `Could not queue ${result.failed.length} workflow(s): ` +
          result.failed
            .map((f) => `${f.workflowId} (${f.error})`)
            .join('; ')
            .slice(0, MAX_ERROR_LENGTH),
      );
    }
    return result;
  }

  /**
   * Enabled workflows of THIS organization, for this trigger type, whose scope covers the
   * event's project: the whole workspace, or exactly that project.
   * (The organization and trigger-type filters repeat what the workspace and the later trigger
   * check already guarantee: they are kept as a second lock, and they use the index.)
   */
  matchingWorkflows(organizationId: string, event: TaskEventPayload): Promise<Workflow[]> {
    return this.prisma.workflow.findMany({
      where: {
        organizationId,
        enabled: true,
        archivedAt: null,
        triggerType: event.event,
        workspaceId: event.workspaceId,
        OR: [{ projectId: null }, { projectId: event.projectId }],
      },
      orderBy: { id: 'asc' },
    });
  }

  private async consider(
    workflow: Workflow,
    message: OutboxMessage,
    event: TaskEventPayload,
    result: EngineResult,
  ): Promise<void> {
    const def = parseWorkflowDefinition(workflow.schemaVersion, {
      trigger: workflow.trigger,
      conditions: workflow.conditions,
      actions: workflow.actions,
    });
    if (!def.ok) {
      // Damaged or unsupported: retrying can never fix it, so skip it and keep going.
      this.log.warn(`Workflow ${workflow.id} has an unusable definition: ${def.error}`);
      result.skipped.push({ workflowId: workflow.id, reason: 'broken_definition' });
      return;
    }
    if (!triggerFitsEvent(def.definition.trigger, event)) {
      result.skipped.push({ workflowId: workflow.id, reason: 'trigger_options' });
      return;
    }
    const verdict = canChainWorkflow(event.chain, workflow.id);
    if (!verdict.ok) {
      this.log.warn(
        `Workflow ${workflow.id} not run: ${verdict.reason} (depth ${event.chain.depth})`,
      );
      result.skipped.push({ workflowId: workflow.id, reason: verdict.reason });
      return;
    }
    try {
      const executionId = await this.createExecution(
        workflow,
        { schemaVersion: workflow.schemaVersion, ...def.definition },
        message,
        event,
      );
      if (executionId) result.queued.push(executionId);
      else result.alreadyQueued.push(workflow.id);
    } catch (error) {
      // Not this run's message any more: stop at once (nothing of this workflow was written).
      if (error instanceof LeaseLostError) throw error;
      this.log.error(`Could not queue workflow ${workflow.id}: ${describe(error)}`);
      result.failed.push({ workflowId: workflow.id, error: describe(error) });
    }
  }

  /**
   * One transaction: the execution row and the outbox message that will run it. The database
   * rule UNIQUE(workflowId, eventId) decides a race; the loser inserts nothing and returns null.
   */
  async createExecution(
    workflow: Workflow,
    definition: unknown,
    message: OutboxMessage,
    event: TaskEventPayload,
  ): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.workflowExecution.createManyAndReturn({
        data: [
          {
            organizationId: workflow.organizationId,
            workflowId: workflow.id,
            workflowName: workflow.name,
            workflowVersion: workflow.version,
            definition: definition as Prisma.InputJsonValue,
            eventId: message.id,
            eventType: event.event,
            context: event as unknown as Prisma.InputJsonValue,
            depth: event.chain.depth,
            ancestorWorkflowIds: [...event.chain.ancestorWorkflowIds],
          },
        ],
        skipDuplicates: true,
        select: { id: true },
      });
      const row = rows[0];
      if (!row) {
        await message.fence?.assertOwned(tx);
        return null; // this workflow already has an execution for this event
      }
      const payload: WorkflowExecutionRunPayload = {
        executionId: row.id,
        workflowId: workflow.id,
      };
      await this.outbox.add(tx, {
        organizationId: workflow.organizationId,
        type: WORKFLOW_EXECUTION_RUN,
        payload,
        dedupeKey: `${WORKFLOW_EXECUTION_RUN}:${row.id}`,
      });
      // The last statement before the commit: the execution and its queue message exist only if
      // this run still owns the event's outbox message.
      await message.fence?.assertOwned(tx);
      return row.id;
    });
  }
}
