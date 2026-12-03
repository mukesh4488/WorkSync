import type { INestApplication } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { REALTIME_PATH } from '@worksync/shared';
import type { IncomingMessage } from 'node:http';
import type { ServerOptions } from 'socket.io';

/**
 * Socket.IO server settings.
 *  - Lives under /api/v1 so the same proxy rule that forwards the REST API also carries it.
 *  - Browsers always send an Origin header when opening a connection. If it is not our own
 *    website the connection is refused, which stops other websites from using a visitor's
 *    login cookie to open a connection ("cross-site WebSocket hijacking"). Tools without an
 *    Origin header (our tests) are still allowed; they cannot borrow someone's cookies anyway.
 *  - Messages are capped at 10 KB; real-time messages are tiny hints.
 */
export class WorksyncIoAdapter extends IoAdapter {
  constructor(
    app: INestApplication,
    private readonly allowedOrigin: string,
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: ServerOptions) {
    const allowed = new URL(this.allowedOrigin).origin;
    return super.createIOServer(port, {
      ...options,
      path: REALTIME_PATH,
      serveClient: false,
      maxHttpBufferSize: 10_000,
      cors: { origin: allowed, credentials: true },
      allowRequest: (
        req: IncomingMessage,
        callback: (error: string | null | undefined, success: boolean) => void,
      ) => {
        const origin = req.headers.origin;
        callback(null, origin === undefined || origin === allowed);
      },
    }) as unknown;
  }
}
