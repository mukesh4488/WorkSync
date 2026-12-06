import '@/lib/zod-config';
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router-dom';
import { router } from '@/app/router';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { authKeys } from '@/features/auth/use-auth';
import { setSessionExpiredHandler } from '@/lib/api';
import { queryClient } from '@/lib/query-client';
import './index.css';

// If the session can no longer be refreshed, mark the user as logged out.
// The route guards then send them to the login screen.
setSessionExpiredHandler(() => {
  queryClient.setQueryData(authKeys.me, null);
});

const container = document.getElementById('root');
if (!container) throw new Error('Root element #root not found');

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={200}>
        <RouterProvider router={router} />
        <Toaster position="top-right" />
      </TooltipProvider>
    </QueryClientProvider>
  </StrictMode>,
);
