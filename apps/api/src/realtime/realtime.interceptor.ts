import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, tap } from 'rxjs';
import type { AuthenticatedRequest } from '../common/authenticated-request';
import { RealtimeService } from './realtime.service';
import { SKIP_ORG_HINT_KEY } from './skip-org-hint.decorator';

const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * After ANY successful change under /organizations/:orgId/..., tell the people watching that
 * organization. One place instead of a call in every service, so a new feature cannot forget it.
 * It only fires when the request got through the membership check and the handler succeeded
 * (a failed or refused request changes nothing, so nothing is announced). The event contains
 * ids only; the data itself is re-read through the normal, permission-checked REST API.
 */
@Injectable()
export class RealtimeInterceptor implements NestInterceptor {
  constructor(
    private readonly realtime: RealtimeService,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (READ_ONLY_METHODS.has(req.method)) return next.handle();
    const skip = this.reflector.getAllAndOverride<boolean | undefined>(SKIP_ORG_HINT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return next.handle();

    return next.handle().pipe(
      tap(() => {
        if (!req.user || !req.membership) return;
        const params = req.params as Record<string, string | undefined>;
        this.realtime.publishOrgChange({
          organizationId: req.membership.organizationId,
          projectId: params.projectId ?? null,
          taskId: params.taskId ?? null,
          actorId: req.user.id,
        });
      }),
    );
  }
}
