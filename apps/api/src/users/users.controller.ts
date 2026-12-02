import { Body, Controller, HttpCode, Patch, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ChangePasswordInput,
  changePasswordSchema,
  DeactivateAccountInput,
  deactivateAccountSchema,
  PublicUser,
  UpdateProfileInput,
  updateProfileSchema,
} from '@worksync/shared';
import type { Request, Response } from 'express';
import { AuthService } from '../auth/auth.service';
import { CookieService } from '../auth/cookie.service';
import { AuthUser, CurrentUser } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from './users.service';

@Controller('users/me')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly auth: AuthService,
    private readonly cookies: CookieService,
    private readonly prisma: PrismaService,
  ) {}

  @Patch()
  async updateProfile(
    @CurrentUser() current: AuthUser,
    @Body(new ZodValidationPipe(updateProfileSchema)) body: UpdateProfileInput,
  ): Promise<{ user: PublicUser }> {
    return { user: await this.users.updateProfile(current.id, body) };
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('password')
  async changePassword(
    @CurrentUser() current: AuthUser,
    @Body(new ZodValidationPipe(changePasswordSchema)) body: ChangePasswordInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ user: PublicUser }> {
    await this.users.changePassword(current.id, body, req.ip);
    // All sessions were revoked; give THIS device a fresh one so the user stays logged in.
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: current.id } });
    const session = await this.auth.startSession(user, {
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
    this.cookies.setAuthCookies(res, session.accessToken, session.refreshToken);
    return { user: session.user };
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(204)
  @Post('deactivate')
  async deactivate(
    @CurrentUser() current: AuthUser,
    @Body(new ZodValidationPipe(deactivateAccountSchema)) body: DeactivateAccountInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.users.deactivate(current.id, body, req.ip);
    this.cookies.clearAuthCookies(res);
  }
}
