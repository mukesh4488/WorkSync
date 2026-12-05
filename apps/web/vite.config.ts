import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
// Browser end-to-end tests run their own stack on other ports and point the proxy at it.
const apiTarget = process.env.WORKSYNC_API_URL ?? 'http://localhost:4000';
const collabTarget = process.env.WORKSYNC_COLLAB_URL ?? 'ws://localhost:4001';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': here('./src'),
      // Use the shared package's TypeScript source directly (no build step needed in the browser).
      '@worksync/shared': here('../../packages/shared/src/index.ts'),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    // The browser talks to the SAME origin (localhost:5173); Vite forwards /api to the backend.
    // This keeps login cookies first-party, exactly like a production setup behind one domain.
    proxy: {
      '/api': { target: apiTarget, changeOrigin: false, ws: true },
      // Live document editing: the collaboration server (WebSocket), kept on the same origin too.
      '/collab': {
        target: collabTarget,
        ws: true,
        changeOrigin: false,
        rewrite: (path) => path.replace(/^\/collab/, ''),
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    globals: true,
    css: false,
  },
});
