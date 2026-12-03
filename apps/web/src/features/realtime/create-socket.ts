import { REALTIME_PATH } from '@worksync/shared';
import { io, type Socket } from 'socket.io-client';

/**
 * Makes (but does not start) the live connection. It uses the same address as the website, so
 * the login cookie is sent automatically (Vite forwards /api, including this, to the backend).
 * Kept in its own file so tests can replace it with a fake.
 */
export function createSocket(): Socket {
  return io({ path: REALTIME_PATH, withCredentials: true, autoConnect: false });
}
