import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { authKeys } from '@/features/auth/use-auth';
import * as authApi from '@/features/auth/auth-api';

export function useUpdateProfile() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: authApi.updateProfile,
    onSuccess: (user) => queryClient.setQueryData(authKeys.me, user),
  });
}

export function useChangePassword() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: authApi.changePassword,
    // The server starts a fresh session for this device; refresh our copy of the user.
    onSuccess: (user) => queryClient.setQueryData(authKeys.me, user),
  });
}

export function useDeactivateAccount() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: authApi.deactivateAccount,
    onSuccess: () => {
      queryClient.clear();
      queryClient.setQueryData(authKeys.me, null);
      void navigate('/login', { replace: true });
    },
  });
}
