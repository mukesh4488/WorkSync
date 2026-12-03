import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ChatModule } from '../chat/chat.module';
import { InvitationsController, OrgInvitationsController } from './invitations.controller';
import { InvitationsService } from './invitations.service';
import { MembersController } from './members.controller';
import { MembersService } from './members.service';
import { OrganizationController, OrganizationsController } from './organizations.controller';
import { OrganizationsService } from './organizations.service';
import { WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

@Module({
  imports: [AuthModule, ChatModule],
  controllers: [
    OrganizationsController,
    OrganizationController,
    MembersController,
    OrgInvitationsController,
    InvitationsController,
    WorkspacesController,
  ],
  providers: [OrganizationsService, MembersService, InvitationsService, WorkspacesService],
})
export class OrganizationsModule {}
