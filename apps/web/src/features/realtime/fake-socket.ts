import { vi } from 'vitest';
import type { Socket } from 'socket.io-client';

type Handler = (...args: never[]) => void;

/** A stand-in for the live connection that tests can drive by hand. */
export function makeFakeSocket() {
  const handlers = new Map<string, Set<Handler>>();
  const emitted: { event: string; payload: unknown }[] = [];
  /** What the fake server answers to messages that expect an acknowledgement. */
  let ack: unknown = { ok: true };
  const socket = {
    on: vi.fn((event: string, handler: Handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
      return socket;
    }),
    off: vi.fn((event: string, handler: Handler) => {
      handlers.get(event)?.delete(handler);
      return socket;
    }),
    emit: vi.fn((event: string, payload?: unknown, callback?: (a: unknown) => void) => {
      emitted.push({ event, payload });
      if (typeof callback === 'function') callback(ack);
      return socket;
    }),
    connect: vi.fn(() => socket),
    disconnect: vi.fn(() => socket),
  };
  return {
    socket: socket as unknown as Socket,
    mocks: socket,
    emitted,
    setAck: (value: unknown) => {
      ack = value;
    },
    /** Pretend the server sent an event. */
    receive: (event: string, ...args: unknown[]) =>
      handlers.get(event)?.forEach((h) => (h as (...a: unknown[]) => void)(...args)),
    listenerCount: (event: string) => handlers.get(event)?.size ?? 0,
  };
}
