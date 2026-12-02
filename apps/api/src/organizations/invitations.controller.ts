import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  CreatedInvitationDto,
  CreateInvitationInput,
  createInvitationSchema,
  InvitationDto,
  InvitationPreview,
  InvitationTokenInput,
  invitationTokenSchema,
  OrganizationSummary,
  Permission,
} from '@worksync/shared';
import type { Request } from 'express';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { AuthUser, CurrentUser, OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { InvitationsService } from './invitations.service';

/** Managing invitations from inside an organization (Owner / Admin). */
@Controller('organizations/:orgId/invitations')
@UseGuards(MembershipGuard)
@RequirePermission(Permission.MEMBER_MANAGE)
export class OrgInvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  @Get()
  async list(@OrgCtx() ctx: OrgContext): Promise<{ invitations: InvitationDto[] }> {
    return { invitations: await this.invitations.listPending(ctx.organizationId) };
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post()
  async create(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(createInvitationSchema)) body: CreateInvitationInput,
    @Req() req: Request,
  ): Promise<{ invitation: CreatedInvitationDto }> {
    return { invitation: await this.invitations.create(ctx, body, req.ip) };
  }

  @HttpCode(204)
  @Delete(':invitationId')
  async revoke(
    @OrgCtx() ctx: OrgContext,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.invitations.revoke(ctx, invitationId, req.ip);
  }
}

/**
 * The invited person's side. Needs a login, but NOT membership (they are not a member yet).
 * The secret token in the body is the credential; limits stop guessing attempts.
 */
@Controller('invitations')
@Throttle({ default: { limit: 10, ttl: 60_000 } })
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  @HttpCode(200)
  @Post('preview')
  async preview(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(invitationTokenSchema)) body: InvitationTokenInput,
  ): Promise<{ invitation: InvitationPreview }> {
    return { invitation: await this.invitations.preview(user, body.token) };
  }

  @HttpCode(200)
  @Post('accept')
  async accept(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(invitationTokenSchema)) body: InvitationTokenInput,
    @Req() req: Request,
  ): Promise<{ organization: OrganizationSummary }> {
    return { organization: await this.invitations.accept(user, body.token, req.ip) };
  }

  @HttpCode(204)
  @Post('reject')
  async reject(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(invitationTokenSchema)) body: InvitationTokenInput,
    @Req() req: Request,
  ): Promise<void> {
    await this.invitations.reject(user, body.token, req.ip);
  }
}
