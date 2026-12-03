import '@testing-library/jest-dom/vitest';
import { vi } from 'vitest';

// Tests never open a real live connection; this stand-in does nothing.
vi.mock('@/features/realtime/create-socket', () => {
  const socket = {
    on: () => socket,
    off: () => socket,
    emit: () => socket,
    connect: () => socket,
    disconnect: () => socket,
    connected: false,
  };
  return { createSocket: () => socket };
});
