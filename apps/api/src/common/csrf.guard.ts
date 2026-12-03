import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Env } from '../config/env';
import { SKIP_CSRF_KEY } from './skip-csrf.decorator';

export const CSRF_HEADER = 'x-requested-with';
export const CSRF_HEADER_VALUE = 'worksync';

/**
 * CSRF protection for cookie-based login (defence in depth):
 *  1. Cookies are SameSite=Lax, so browsers don't send them on cross-site POSTs.
 *  2. Any state-changing request must carry the custom header
 *     "X-Requested-With: worksync". A hostile website cannot add this header
 *     without passing a CORS check, which we only allow for our own frontend.
 *  3. If the browser sends an Origin header, it must be our frontend.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly allowedOrigin: string;

  constructor(
    config: ConfigService<Env, true>,
    private readonly reflector: Reflector,
  ) {
    this.allowedOrigin = new URL(config.get('WEB_ORIGIN', { infer: true })).origin;
  }

  canActivate(context: ExecutionContext): boolean {
    if (
      this.reflector.getAllAndOverride<boolean>(SKIP_CSRF_KEY, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      return true;
    }
    const req = context.switchToHttp().getRequest<Request>();
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;

    const origin = req.headers.origin;
    if (origin && origin !== this.allowedOrigin) {
      throw new ForbiddenException('Request origin is not allowed');
    }
    if (req.headers[CSRF_HEADER] !== CSRF_HEADER_VALUE) {
      throw new ForbiddenException('Missing required request header');
    }
    return true;
  }
}
