import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  LoginInput,
  loginSchema,
  PublicUser,
  RegisterInput,
  registerSchema,
} from '@worksync/shared';
import type { Request, Response } from 'express';
import { AuthUser, CurrentUser } from '../common/authenticated-request';
import { Public } from '../common/public.decorator';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { CookieService, REFRESH_COOKIE } from './cookie.service';
import { SessionMeta } from './token.service';
import { toPublicUser } from './user.mapper';

/** Header carrying the one-time recovery key of a refresh (ADR-035, point 9). */
export const REFRESH_RECOVERY_HEADER = 'x-refresh-recovery-key';

// Brute-force protection: at most 10 attempts per minute per IP on these routes.
const STRICT_LIMIT = { default: { limit: 10, ttl: 60_000 } };

function sessionMeta(req: Request): SessionMeta {
  return { ip: req.ip, userAgent: req.headers['user-agent'] };
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly cookies: CookieService,
    private readonly prisma: PrismaService,
  ) {}

  @Public()
  @Throttle(STRICT_LIMIT)
  @Post('register')
  async register(
    @Body(new ZodValidationPipe(registerSchema)) body: RegisterInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ user: PublicUser }> {
    const session = await this.auth.register(body, sessionMeta(req));
    this.cookies.setAuthCookies(res, session.accessToken, session.refreshToken);
    return { user: session.user };
  }

  @Public()
  @Throttle(STRICT_LIMIT)
  @HttpCode(200)
  @Post('login')
  async login(
    @Body(new ZodValidationPipe(loginSchema)) body: LoginInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ user: PublicUser }> {
    const session = await this.auth.login(body, sessionMeta(req));
    this.cookies.setAuthCookies(res, session.accessToken, session.refreshToken);
    return { user: session.user };
  }

  /** Public because the access token may already have expired; the refresh cookie is the credential. */
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(200)
  @Post('refresh')
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ user: PublicUser }> {
    const raw = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE];
    if (!raw) throw new UnauthorizedException('Not authenticated');
    try {
      const key = req.headers[REFRESH_RECOVERY_HEADER];
      const session = await this.auth.refresh(
        raw,
        sessionMeta(req),
        typeof key === 'string' ? key : undefined,
      );
      this.cookies.setAuthCookies(res, session.accessToken, session.refreshToken);
      return { user: session.user };
    } catch (error) {
      this.cookies.clearAuthCookies(res);
      throw error;
    }
  }

  @Public()
  @HttpCode(204)
  @Post('logout')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const raw = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE];
    await this.auth.logout(raw);
    this.cookies.clearAuthCookies(res);
  }

  @Get('me')
  async me(@CurrentUser() current: AuthUser): Promise<{ user: PublicUser }> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: current.id } });
    return { user: toPublicUser(user) };
  }
}
