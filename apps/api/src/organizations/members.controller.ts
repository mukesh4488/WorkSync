import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ChangeMemberRoleInput,
  changeMemberRoleSchema,
  MemberDto,
  Permission,
} from '@worksync/shared';
import type { Request } from 'express';
import { MembershipGuard } from '../authz/membership.guard';
import { RequirePermission } from '../authz/require-permission.decorator';
import { OrgContext, OrgCtx } from '../common/authenticated-request';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { MembersService } from './members.service';

@Controller('organizations/:orgId/members')
@UseGuards(MembershipGuard)
export class MembersController {
  constructor(private readonly members: MembersService) {}

  @Get()
  async list(@OrgCtx() ctx: OrgContext): Promise<{ members: MemberDto[] }> {
    return { members: await this.members.list(ctx.organizationId) };
  }

  @RequirePermission(Permission.MEMBER_MANAGE)
  @Patch(':userId')
  async changeRole(
    @OrgCtx() ctx: OrgContext,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body(new ZodValidationPipe(changeMemberRoleSchema)) body: ChangeMemberRoleInput,
    @Req() req: Request,
  ): Promise<{ member: MemberDto }> {
    return { member: await this.members.changeRole(ctx, userId, body, req.ip) };
  }

  @RequirePermission(Permission.MEMBER_MANAGE)
  @HttpCode(204)
  @Delete(':userId')
  async remove(
    @OrgCtx() ctx: OrgContext,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.members.remove(ctx, userId, req.ip);
  }
}
