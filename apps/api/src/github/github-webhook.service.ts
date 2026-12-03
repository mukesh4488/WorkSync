import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@worksync/database';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from '../queue/outbox.service';
import { GitHubConfig } from './github-config.service';

export const GITHUB_EVENT_RECEIVED = 'github.event.received';

/** Pull request actions that can change what we show or do. Everything else is ignored. */
const HANDLED_ACTIONS = new Set([
  'opened',
  'reopened',
  'edited',
  'synchronize',
  'closed',
  'ready_for_review',
  'converted_to_draft',
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_NAME = /^[a-z_]{1,50}$/;
const DELIVERY_ID = /^[A-Za-z0-9-]{8,100}$/;
const SIGNATURE = /^sha256=([a-f0-9]{64})$/;

export interface WebhookResult {
  /** HTTP status to answer with. */
  status: 200 | 202;
  outcome: 'queued' | 'duplicate' | 'ignored' | 'pong';
}

/** The slice of a pull request event we keep. The rest of GitHub's payload is never stored. */
export interface StoredPullRequestEvent {
  action: string;
  number: number;
  pullRequest: {
    title: string;
    url: string | null;
    state: 'open' | 'closed';
    merged: boolean;
    headRef: string;
  };
}

const str = (v: unknown, max: number): string | null =>
  typeof v === 'string' ? v.slice(0, max) : null;

/**
 * Receives GitHub's webhook calls (ADR-030). Order matters and is deliberate:
 *   1. find the repository, 2. check the signature on the RAW bytes (before parsing anything),
 *   3. only then read the content, 4. store it and its outbox message in ONE transaction.
 * Nothing is done with the content here: a background worker does that, so GitHub gets a fast
 * answer and a failure never loses an event.
 */
@Injectable()
export class GitHubWebhookService {
  private readonly log = new Logger(GitHubWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: GitHubConfig,
    private readonly outbox: OutboxService,
  ) {}

  private signatureMatches(secret: string, body: Buffer, header: string | undefined): boolean {
    const match = header ? SIGNATURE.exec(header) : null;
    if (!match) return false;
    const expected = createHmac('sha256', secret).update(body).digest();
    const given = Buffer.from(match[1]!, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  async receive(
    repositoryId: string,
    headers: Record<string, string | string[] | undefined>,
    body: unknown,
  ): Promise<WebhookResult> {
    const one = (name: string) => {
      const v = headers[name];
      return typeof v === 'string' ? v : undefined;
    };
    if (!UUID.test(repositoryId)) throw new NotFoundException();
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Invalid payload');

    const repo = await this.prisma.gitHubRepository.findUnique({
      where: { id: repositoryId },
      select: {
        id: true,
        organizationId: true,
        githubRepoId: true,
        isActive: true,
        webhookSecretEnc: true,
      },
    });
    // The same answer for "no such repository" and "switched off", so neither can be probed.
    if (!repo || !repo.isActive) throw new NotFoundException();

    const secret = this.config
      .require()
      .decrypt(repo.webhookSecretEnc, this.config.webhookContext(repo.organizationId, repo.id));
    if (!this.signatureMatches(secret, body, one('x-hub-signature-256'))) {
      this.log.warn(`Webhook with a bad signature for repository ${repo.id}`);
      throw new UnauthorizedException('Invalid signature');
    }

    // ---- From here on the sender is proven to be GitHub, holding this repository's secret.
    const eventType = one('x-github-event');
    const deliveryId = one('x-github-delivery');
    if (!eventType || !EVENT_NAME.test(eventType) || !deliveryId || !DELIVERY_ID.test(deliveryId)) {
      throw new BadRequestException('Missing or invalid GitHub headers');
    }
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(body.toString('utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
      payload = parsed as Record<string, unknown>;
    } catch {
      throw new BadRequestException('Invalid payload');
    }
    // A delivery signed for this repository must be about this repository.
    const reported = (payload.repository as { id?: unknown } | undefined)?.id;
    if (reported !== undefined && String(reported) !== repo.githubRepoId) {
      throw new BadRequestException('Payload is for a different repository');
    }
    if (eventType === 'ping') return { status: 200, outcome: 'pong' };

    const action = str(payload.action, 50);
    const stored = eventType === 'pull_request' ? this.reduce(payload, action) : null;
    const handled = stored !== null && action !== null && HANDLED_ACTIONS.has(action);

    try {
      await this.prisma.$transaction(async (tx) => {
        const event = await tx.gitHubEvent.create({
          data: {
            organizationId: repo.organizationId,
            repositoryId: repo.id,
            deliveryId,
            eventType,
            action,
            payload: handled ? (stored as unknown as Prisma.InputJsonValue) : {},
            status: handled ? 'RECEIVED' : 'IGNORED',
            processedAt: handled ? null : new Date(),
          },
          select: { id: true },
        });
        if (handled) {
          await this.outbox.add(tx, {
            organizationId: repo.organizationId,
            type: GITHUB_EVENT_RECEIVED,
            payload: { eventId: event.id },
            dedupeKey: `github.event:${event.id}`,
          });
        }
      });
    } catch (error) {
      // GitHub retries a delivery with the same id: already stored, so nothing more to do.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return { status: 200, outcome: 'duplicate' };
      }
      throw error;
    }
    return handled ? { status: 202, outcome: 'queued' } : { status: 200, outcome: 'ignored' };
  }

  /** Keeps only what is needed, with lengths capped. Returns null if the event is malformed. */
  private reduce(
    payload: Record<string, unknown>,
    action: string | null,
  ): StoredPullRequestEvent | null {
    const pr = payload.pull_request as Record<string, unknown> | undefined;
    const number = Number(payload.number ?? pr?.number);
    const title = str(pr?.title, 500);
    const headRef = str((pr?.head as { ref?: unknown } | undefined)?.ref, 250);
    if (!pr || action === null || !Number.isSafeInteger(number) || number < 1 || title === null) {
      return null;
    }
    return {
      action,
      number,
      pullRequest: {
        title,
        url: str(pr.html_url, 500),
        state: pr.state === 'closed' ? 'closed' : 'open',
        merged: pr.merged === true,
        headRef: headRef ?? '',
      },
    };
  }
}
