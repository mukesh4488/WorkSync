import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PublicUser } from '@worksync/shared';
import { useContext } from 'react';
import { useNavigate } from 'react-router-dom';
import { useWorkspaceStore } from '@/features/organizations/workspace-store';
import * as authApi from './auth-api';
import { UserContext } from './user-context';

export const authKeys = { me: ['auth', 'me'] as const };

/** The logged-in user. `data` is null when logged out, undefined while still loading. */
export function useCurrentUser() {
  return useQuery({
    queryKey: authKeys.me,
    queryFn: authApi.fetchCurrentUser,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** For screens that only render when logged in (inside RequireAuth). */
export function useUser(): PublicUser {
  const user = useContext(UserContext);
  if (!user) throw new Error('useUser must be used inside <RequireAuth>');
  return user;
}

export function useLogin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: authApi.login,
    onSuccess: (user) => queryClient.setQueryData(authKeys.me, user),
  });
}

export function useRegister() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: authApi.register,
    onSuccess: (user) => queryClient.setQueryData(authKeys.me, user),
  });
}

export function useLogout() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: authApi.logout,
    // Whether or not the server call worked, forget everything cached for this user.
    onSettled: () => {
      useWorkspaceStore.getState().clear(); // don't carry one person's last organization to the next
      queryClient.clear();
      queryClient.setQueryData(authKeys.me, null);
      void navigate('/login', { replace: true });
    },
  });
}
