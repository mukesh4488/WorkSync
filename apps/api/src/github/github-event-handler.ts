import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { Prisma, PullRequestState } from '@worksync/database';
import { GITHUB_MAX_TASK_REFS, parseTaskKeys, type TaskKeyRef } from '@worksync/shared';
import { PrismaService } from '../prisma/prisma.service';
import { ActivityService } from '../projects/activity.service';
import {
  LeaseLostError,
  OutboxHandlerRegistry,
  type OutboxFence,
  type OutboxMessage,
} from '../queue/outbox-handlers';
import { QueueConfig } from '../queue/queue.config';
import { OrgChangeRelay } from '../realtime/org-change-relay';
import { TaskEventsService } from '../tasks/task-events.service';
import { TasksService } from '../tasks/tasks.service';
import { GITHUB_EVENT_RECEIVED, type StoredPullRequestEvent } from './github-webhook.service';

const SOURCE = 'github';
const MAX_ERROR_LENGTH = 500;

interface Touched {
  taskId: string;
  projectId: string;
}

/**
 * Turns a stored pull request event into task links and, only if the project allows it, a
 * completed task (ADR-030), and starts "pull request merged" workflows (ADR-031). Runs in the background worker, "at least once", so every step is
 * safe to repeat:
 *   - the event row is locked and only a RECEIVED event is processed (then marked PROCESSED);
 *   - a link that is already MERGED never goes back, so a merge is acted on one time only;
 *   - completing re-reads the task under a lock and ignores one that is already finished.
 * All of it happens in ONE transaction, so a crash leaves nothing half done. The last statement of
 * that transaction is the fence (ADR-040): a run that no longer owns the outbox message (its lease
 * ran out, someone else claimed it) rolls back and changes nothing.
 */
@Injectable()
export class GitHubEventHandler implements OnModuleInit {
  private readonly log = new Logger(GitHubEventHandler.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: OutboxHandlerRegistry,
    private readonly tasks: TasksService,
    private readonly taskEvents: TaskEventsService,
    private readonly activity: ActivityService,
    private readonly relay: OrgChangeRelay,
    private readonly queue: QueueConfig,
  ) {}

  onModuleInit(): void {
    this.registry.register(GITHUB_EVENT_RECEIVED, (message) => this.handle(message));
  }

  async handle(message: OutboxMessage): Promise<void> {
    const eventId = (message.payload as { eventId?: unknown } | null)?.eventId;
    if (typeof eventId !== 'string') throw new Error('Outbox message has no event id');
    let touched: Touched[];
    try {
      touched = await this.process(message.organizationId, eventId, message.fence);
    } catch (error) {
      // Not this run's message any more: nothing was written, and it is not the event's fault.
      if (error instanceof LeaseLostError) throw error;
      // The last attempt: record the failure on the event, fenced. A stale run gets LeaseLostError
      // from here, which replaces the original error (the event is not its to fail any more).
      if (message.attempt >= this.queue.attempts) await this.markFailed(message, eventId, error);
      throw error;
    }
    // After the commit: tell people watching that these tasks changed (ids only).
    for (const t of touched) {
      await this.relay.publish({
        organizationId: message.organizationId,
        projectId: t.projectId,
        taskId: t.taskId,
        actorId: null,
      });
    }
  }

  /**
   * The event is marked FAILED only by the run that still owns the outbox message, and the update and
   * the ownership check are ONE transaction (the check is its last statement, as in `process`): a
   * stale run (frozen or slow, its lease taken over by another worker) writes nothing and reports
   * LeaseLostError. Any other failure here is logged and ignored: the event then stays RECEIVED, which
   * is the safe state (recovery or a person can still see it).
   */
  private async markFailed(message: OutboxMessage, eventId: string, error: unknown): Promise<void> {
    const text = (error instanceof Error ? error.message : 'Unknown error').slice(
      0,
      MAX_ERROR_LENGTH,
    );
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.gitHubEvent.updateMany({
          where: { id: eventId, organizationId: message.organizationId, status: 'RECEIVED' },
          data: { status: 'FAILED', error: text, processedAt: new Date() },
        });
        await message.fence?.assertOwned(tx);
      });
    } catch (e) {
      if (e instanceof LeaseLostError) throw e;
      this.log.error(`Could not mark GitHub event ${eventId} as failed`);
    }
  }

  private async process(
    organizationId: string,
    eventId: string,
    fence?: OutboxFence,
  ): Promise<Touched[]> {
    return this.prisma.$transaction(
      async (tx) => {
        // Lock the event: a second worker handling the same event waits here, then sees PROCESSED.
        const locked = await tx.$queryRaw<{ status: string }[]>`
          SELECT "status" FROM "github_events"
          WHERE "id" = ${eventId}::uuid AND "organizationId" = ${organizationId}::uuid
          FOR UPDATE`;
        if (locked[0]?.status !== 'RECEIVED') {
          await fence?.assertOwned(tx); // already dealt with: say so only if this run still owns the message
          return [];
        }

        const event = await tx.gitHubEvent.findFirstOrThrow({
          where: { id: eventId, organizationId },
        });
        const finish = (status: 'PROCESSED' | 'IGNORED', error?: string) =>
          tx.gitHubEvent.update({
            where: { id: event.id },
            data: { status, error: error ?? null, processedAt: new Date() },
          });

        const repo = await tx.gitHubRepository.findFirst({
          where: { id: event.repositoryId, organizationId },
        });
        const pr = this.read(event.payload);
        if (!repo || !repo.isActive || !pr) {
          await finish('IGNORED', !pr ? 'Unreadable payload' : 'Repository is no longer connected');
          await fence?.assertOwned(tx);
          return [];
        }

        // Task keys come from the title and branch name only, never the free-text description.
        const refs = this.refs(pr);
        if (refs.length === 0) {
          await finish('PROCESSED');
          await fence?.assertOwned(tx);
          return [];
        }
        // Only tasks of projects in THIS repository's workspace can ever be linked.
        const tasks = await tx.task.findMany({
          where: {
            organizationId,
            OR: refs.map((r) => ({
              number: r.number,
              project: { key: r.projectKey, workspaceId: repo.workspaceId, organizationId },
            })),
          },
          select: {
            id: true,
            number: true,
            title: true,
            projectId: true,
            project: { select: { key: true, githubMergeCompletes: true, workspaceId: true } },
          },
        });

        // Two different deliveries for the same pull request must not decide "first merge" at the
        // same time. This lock (held until the transaction ends) makes the second one wait, then
        // read the committed MERGED state and skip.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${repo.id}:${pr.number}`}))`;

        const state = pr.pullRequest.merged
          ? 'MERGED'
          : pr.pullRequest.state === 'closed'
            ? 'CLOSED'
            : 'OPEN';
        const isMergeEvent = pr.action === 'closed' && pr.pullRequest.merged;
        const touched: Touched[] = [];
        for (const task of tasks) {
          const where = {
            taskId_repositoryId_kind_externalId: {
              taskId: task.id,
              repositoryId: repo.id,
              kind: 'PULL_REQUEST' as const,
              externalId: String(pr.number),
            },
          };
          const existing = await tx.taskGitHubLink.findUnique({ where });
          // A merged pull request stays merged, whatever late or repeated events say afterwards.
          const prState: PullRequestState = existing?.prState === 'MERGED' ? 'MERGED' : state;
          const data = {
            title: pr.pullRequest.title,
            branchName: pr.pullRequest.headRef || null,
            url: pr.pullRequest.url,
            prState,
          };
          await tx.taskGitHubLink.upsert({
            where,
            create: {
              organizationId,
              taskId: task.id,
              repositoryId: repo.id,
              kind: 'PULL_REQUEST',
              externalId: String(pr.number),
              ...data,
            },
            update: data,
          });
          const key = `${task.project.key}-${task.number}`;
          const meta = {
            key,
            title: task.title,
            pullRequest: pr.number,
            repository: repo.fullName,
          };
          if (!existing) {
            await this.activity.record(
              {
                organizationId,
                projectId: task.projectId,
                actorId: null,
                type: 'task.pr_linked',
                entityType: 'task',
                entityId: task.id,
                metadata: { ...meta, source: SOURCE },
              },
              tx,
            );
          }
          // The merge itself happens once: only the "closed + merged" event, only the first time.
          const firstMerge = isMergeEvent && existing?.prState !== 'MERGED';
          if (firstMerge) {
            await this.activity.record(
              {
                organizationId,
                projectId: task.projectId,
                actorId: null,
                type: 'task.pr_merged',
                entityType: 'task',
                entityId: task.id,
                metadata: { ...meta, source: SOURCE },
              },
              tx,
            );
            if (task.project.githubMergeCompletes) {
              await this.tasks.completeAsSystem(
                tx,
                { organizationId, userId: null, source: SOURCE },
                task.id,
              );
            }
            // Workflows with the "pull request merged" trigger start from here, in the SAME
            // transaction (ids and the pull request number only). Because it sits behind
            // `firstMerge`, repeated or late deliveries can never start them a second time.
            await this.taskEvents.pullRequestMerged(
              tx,
              organizationId,
              { id: task.id, projectId: task.projectId, workspaceId: task.project.workspaceId },
              { repositoryId: repo.id, number: pr.number },
            );
          }
          touched.push({ taskId: task.id, projectId: task.projectId });
        }
        await finish('PROCESSED');
        // The last statement before the commit: a run that no longer owns the message writes nothing.
        await fence?.assertOwned(tx);
        return touched;
      },
      { timeout: 20_000 },
    );
  }

  private refs(pr: StoredPullRequestEvent): TaskKeyRef[] {
    const seen = new Set<string>();
    return [...parseTaskKeys(pr.pullRequest.title), ...parseTaskKeys(pr.pullRequest.headRef)]
      .filter((r) => {
        const id = `${r.projectKey}-${r.number}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .slice(0, GITHUB_MAX_TASK_REFS);
  }

  /** The stored payload came from our own reducer, but it is checked again before use. */
  private read(payload: Prisma.JsonValue): StoredPullRequestEvent | null {
    const p = payload as Partial<StoredPullRequestEvent> | null;
    const pr = p?.pullRequest;
    if (
      !p ||
      typeof p.action !== 'string' ||
      !Number.isSafeInteger(p.number) ||
      !pr ||
      typeof pr.title !== 'string' ||
      typeof pr.headRef !== 'string' ||
      (pr.state !== 'open' && pr.state !== 'closed')
    ) {
      return null;
    }
    return p as StoredPullRequestEvent;
  }
}
