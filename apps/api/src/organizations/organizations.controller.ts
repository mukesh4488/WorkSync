import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CreateOrganizationInput,
  createOrganizationSchema,
  DeleteOrganizationInput,
  deleteOrganizationSchema,
  OrganizationDetail,
  OrganizationSummary,
  Permission,
  TransferOwnershipInput,
  transferOwnershipSchema,
  UpdateOrganizationInput,
  updateOrganizationSchema,
} from '@worksync/shared';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { AuthUser, CurrentUser, OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { OrganizationsService } from './organizations.service';

/** Routes that do not need an organization id: list mine, create new. */
@Controller('organizations')
export class OrganizationsController {
  constructor(private readonly orgs: OrganizationsService) {}

  @Get()
  async list(@CurrentUser() user: AuthUser): Promise<{ organizations: OrganizationSummary[] }> {
    return { organizations: await this.orgs.listMine(user.id) };
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  async create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(createOrganizationSchema)) body: CreateOrganizationInput,
    @Req() req: Request,
  ): Promise<{ organization: OrganizationSummary }> {
    return { organization: await this.orgs.create(user.id, body, req.ip) };
  }
}

/** Routes for one organization. MembershipGuard checks membership and role for every one of them. */
@Controller('organizations/:orgId')
@UseGuards(MembershipGuard)
export class OrganizationController {
  constructor(private readonly orgs: OrganizationsService) {}

  @Get()
  async get(@OrgCtx() ctx: OrgContext): Promise<{ organization: OrganizationDetail }> {
    return { organization: await this.orgs.getDetail(ctx) };
  }

  @RequirePermission(Permission.ORG_UPDATE)
  @Patch()
  async update(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(updateOrganizationSchema)) body: UpdateOrganizationInput,
    @Req() req: Request,
  ): Promise<{ organization: OrganizationDetail }> {
    return { organization: await this.orgs.update(ctx, body, req.ip) };
  }

  @RequirePermission(Permission.ORG_DELETE)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(204)
  @Delete()
  async remove(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(deleteOrganizationSchema)) body: DeleteOrganizationInput,
    @Req() req: Request,
  ): Promise<void> {
    await this.orgs.remove(ctx, body, req.ip);
  }

  @RequirePermission(Permission.ORG_TRANSFER_OWNERSHIP)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(204)
  @Post('transfer-ownership')
  async transfer(
    @OrgCtx() ctx: OrgContext,
    @Body(new ZodValidationPipe(transferOwnershipSchema)) body: TransferOwnershipInput,
    @Req() req: Request,
  ): Promise<void> {
    await this.orgs.transferOwnership(ctx, body, req.ip);
  }

  @HttpCode(204)
  @Post('leave')
  async leave(@OrgCtx() ctx: OrgContext, @Req() req: Request): Promise<void> {
    await this.orgs.leave(ctx, req.ip);
  }
}
