import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import {
  RT_CHAT_JOIN,
  RT_CHAT_ONLINE,
  RT_CHAT_LEAVE,
  RT_CHAT_TYPING,
  RT_FOCUS_TASK,
  RT_JOIN_ORG,
  RT_JOIN_PROJECT,
  RT_LEAVE_PROJECT,
  TYPING_MIN_INTERVAL_MS,
  chatJoinPayload,
  chatLeavePayload,
  chatTypingPayload,
  focusTaskPayload,
  readCookie,
  joinOrgPayload,
  joinProjectPayload,
  type ChatTypingEvent,
  type RealtimeAck,
} from '@worksync/shared';
import type { DefaultEventsMap, Server, Socket } from 'socket.io';
import { ACCESS_COOKIE } from '../auth/cookie.service';
import { TokenService } from '../auth/token.service';
import { ChannelsService } from '../chat/channels.service';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService, channelRoom, orgRoom, projectRoom, userRoom } from './realtime.service';

interface SocketData {
  userId: string;
  name: string;
  avatarUrl: string | null;
  orgs: Set<string>;
  /** Chat channels this connection is in (channel id -> its organization). Access was checked on joining. */
  channels: Map<string, string>;
  /** When this connection last announced typing, per channel (to limit how often). */
  typingAt: Map<string, number>;
  /** Event counter for the flood guard. */
  windowStart: number;
  windowCount: number;
}
type AppSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;

const FLOOD_WINDOW_MS = 10_000;
const FLOOD_MAX_EVENTS = 60;
const NO_ACCESS: RealtimeAck = { ok: false, error: 'not_found' }; // same answer for "no such" and "not yours"
const BAD_REQUEST: RealtimeAck = { ok: false, error: 'bad_request' };

/**
 * The live connection. Security rules:
 *  - Signing in happens when the connection is made, using the same login cookie as the REST API.
 *    No valid session = the connection is refused.
 *  - Joining an organization or project room is only allowed after a database membership check
 *    (never because the browser says so). Non-members get the same answer as for a missing id.
 *  - Messages from the browser are validated; a connection that floods the server is dropped.
 */
@WebSocketGateway()
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() private server!: Server;
  private readonly logger = new Logger(RealtimeGateway.name);

  constructor(
    private readonly tokens: TokenService,
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly chat: ChannelsService,
  ) {}

  afterInit(server: Server): void {
    this.realtime.attach(server);
    server.use((socket, next) => {
      this.authenticate(socket)
        .then(() => next())
        .catch(() => next(new Error('unauthorized')));
    });
  }

  private async authenticate(socket: Socket): Promise<void> {
    const token = readCookie(socket.handshake.headers.cookie, ACCESS_COOKIE);
    if (!token) throw new Error('no session');
    const userId = await this.tokens.verifyAccessToken(token);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, avatarUrl: true, isActive: true },
    });
    if (!user?.isActive) throw new Error('inactive');
    const data: SocketData = {
      userId: user.id,
      name: user.name,
      avatarUrl: user.avatarUrl,
      orgs: new Set(),
      channels: new Map(),
      typingAt: new Map(),
      windowStart: Date.now(),
      windowCount: 0,
    };
    Object.assign(socket.data as object, data);
  }

  handleConnection(socket: AppSocket): void {
    void socket.join(userRoom(socket.data.userId));
  }

  handleDisconnect(socket: AppSocket): void {
    this.realtime.dropFromPresence(socket.id);
    this.realtime.dropFromOnline(socket.id);
  }

  /** True when this connection is sending too many messages (and has now been dropped). */
  private flooding(socket: AppSocket): boolean {
    const now = Date.now();
    if (now - socket.data.windowStart > FLOOD_WINDOW_MS) {
      socket.data.windowStart = now;
      socket.data.windowCount = 0;
    }
    socket.data.windowCount += 1;
    if (socket.data.windowCount > FLOOD_MAX_EVENTS) {
      this.logger.warn(`Dropping connection ${socket.id}: too many messages`);
      socket.disconnect(true);
      return true;
    }
    return false;
  }

  private async isMember(organizationId: string, userId: string): Promise<boolean> {
    const membership = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId, userId } },
      select: { id: true },
    });
    return membership !== null;
  }

  /** Puts the connection in the organization's room (after a membership check) and counts it as online. */
  private async enterOrg(socket: AppSocket, organizationId: string): Promise<void> {
    socket.data.orgs.add(organizationId);
    await socket.join(orgRoom(organizationId));
    if (this.realtime.online.add(organizationId, socket.data.userId, socket.id)) {
      this.realtime.broadcastOnline(organizationId);
    } else {
      // Not newly online, but this connection has not heard the list yet.
      socket.emit(RT_CHAT_ONLINE, {
        organizationId,
        userIds: this.realtime.online.usersIn(organizationId),
      });
    }
  }

  @SubscribeMessage(RT_JOIN_ORG)
  async joinOrg(
    @ConnectedSocket() socket: AppSocket,
    @MessageBody() body: unknown,
  ): Promise<RealtimeAck> {
    if (this.flooding(socket)) return BAD_REQUEST;
    const parsed = joinOrgPayload.safeParse(body);
    if (!parsed.success) return BAD_REQUEST;
    const { organizationId } = parsed.data;
    if (!(await this.isMember(organizationId, socket.data.userId))) return NO_ACCESS;
    await this.enterOrg(socket, organizationId);
    return { ok: true };
  }

  @SubscribeMessage(RT_JOIN_PROJECT)
  async joinProject(
    @ConnectedSocket() socket: AppSocket,
    @MessageBody() body: unknown,
  ): Promise<RealtimeAck> {
    if (this.flooding(socket)) return BAD_REQUEST;
    const parsed = joinProjectPayload.safeParse(body);
    if (!parsed.success) return BAD_REQUEST;
    const { organizationId, projectId } = parsed.data;
    if (!(await this.isMember(organizationId, socket.data.userId))) return NO_ACCESS;
    // The project must belong to THIS organization.
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, organizationId },
      select: { id: true },
    });
    if (!project) return NO_ACCESS;

    const previous = this.realtime.presence.join(socket.id, {
      organizationId,
      projectId,
      user: { id: socket.data.userId, name: socket.data.name, avatarUrl: socket.data.avatarUrl },
    });
    if (previous && previous !== projectId) {
      await socket.leave(projectRoom(previous));
      this.realtime.broadcastPresence(previous);
    }
    await this.enterOrg(socket, organizationId);
    await socket.join(projectRoom(projectId));
    this.realtime.broadcastPresence(projectId);
    return { ok: true };
  }

  @SubscribeMessage(RT_LEAVE_PROJECT)
  async leaveProject(@ConnectedSocket() socket: AppSocket): Promise<RealtimeAck> {
    if (this.flooding(socket)) return BAD_REQUEST;
    const projectId = this.realtime.presence.projectOf(socket.id);
    if (projectId) {
      await socket.leave(projectRoom(projectId));
      this.realtime.dropFromPresence(socket.id);
    }
    return { ok: true };
  }

  @SubscribeMessage(RT_FOCUS_TASK)
  async focusTask(
    @ConnectedSocket() socket: AppSocket,
    @MessageBody() body: unknown,
  ): Promise<RealtimeAck> {
    if (this.flooding(socket)) return BAD_REQUEST;
    const parsed = focusTaskPayload.safeParse(body);
    if (!parsed.success) return BAD_REQUEST;
    const projectId = this.realtime.presence.projectOf(socket.id);
    if (!projectId) return NO_ACCESS; // join a project first
    const { taskId } = parsed.data;
    if (taskId) {
      // The task must be in the project this connection is watching.
      const task = await this.prisma.task.findFirst({
        where: { id: taskId, projectId },
        select: { id: true },
      });
      if (!task) return NO_ACCESS;
    }
    this.realtime.presence.focusTask(socket.id, taskId);
    this.realtime.broadcastPresence(projectId);
    return { ok: true };
  }

  // ---------------------------------------------------------------- Chat (ADR-027)

  /**
   * Opens a channel's live room. The same database rule as reading history decides: public
   * channels for any organization member, private ones and direct messages only for their
   * members. "No access" and "no such channel" give the same answer.
   */
  @SubscribeMessage(RT_CHAT_JOIN)
  async joinChannel(
    @ConnectedSocket() socket: AppSocket,
    @MessageBody() body: unknown,
  ): Promise<RealtimeAck> {
    if (this.flooding(socket)) return BAD_REQUEST;
    const parsed = chatJoinPayload.safeParse(body);
    if (!parsed.success) return BAD_REQUEST;
    const { organizationId, channelId } = parsed.data;
    if (!(await this.chat.canOpen(organizationId, socket.data.userId, channelId))) return NO_ACCESS;
    await this.enterOrg(socket, organizationId);
    socket.data.channels.set(channelId, organizationId);
    await socket.join(channelRoom(channelId));
    return { ok: true };
  }

  @SubscribeMessage(RT_CHAT_LEAVE)
  async leaveChannel(
    @ConnectedSocket() socket: AppSocket,
    @MessageBody() body: unknown,
  ): Promise<RealtimeAck> {
    if (this.flooding(socket)) return BAD_REQUEST;
    const parsed = chatLeavePayload.safeParse(body);
    if (!parsed.success) return BAD_REQUEST;
    socket.data.channels.delete(parsed.data.channelId);
    await socket.leave(channelRoom(parsed.data.channelId));
    return { ok: true };
  }

  /**
   * "Someone is typing". Only a connection that is in the room AND may post there can send it, at
   * most once every 2 seconds per channel; the name shown comes from the server, never the browser.
   */
  @SubscribeMessage(RT_CHAT_TYPING)
  async typing(
    @ConnectedSocket() socket: AppSocket,
    @MessageBody() body: unknown,
  ): Promise<RealtimeAck> {
    if (this.flooding(socket)) return BAD_REQUEST;
    const parsed = chatTypingPayload.safeParse(body);
    if (!parsed.success) return BAD_REQUEST;
    const { channelId } = parsed.data;
    const organizationId = socket.data.channels.get(channelId);
    if (!organizationId) return NO_ACCESS; // join the channel's room first

    const now = Date.now();
    const last = socket.data.typingAt.get(channelId) ?? 0;
    if (now - last < TYPING_MIN_INTERVAL_MS) return { ok: true }; // too soon: ignored quietly
    if (!(await this.chat.canTypeIn(organizationId, socket.data.userId, channelId))) {
      return NO_ACCESS;
    }
    socket.data.typingAt.set(channelId, now);
    const event: ChatTypingEvent = {
      channelId,
      userId: socket.data.userId,
      name: socket.data.name,
    };
    socket.to(channelRoom(channelId)).emit(RT_CHAT_TYPING, event);
    return { ok: true };
  }
}
