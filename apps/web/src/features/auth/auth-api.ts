import type {
  ChangePasswordInput,
  DeactivateAccountInput,
  LoginInput,
  PublicUser,
  RegisterInput,
  UpdateProfileInput,
} from '@worksync/shared';
import { api, ApiError } from '@/lib/api';

interface UserResponse {
  user: PublicUser;
}

/** Returns the logged-in user, or null if nobody is logged in. */
export async function fetchCurrentUser(): Promise<PublicUser | null> {
  try {
    return (await api.get<UserResponse>('/auth/me')).user;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}

export const login = async (input: LoginInput) =>
  (await api.post<UserResponse>('/auth/login', input)).user;

export const register = async (input: RegisterInput) =>
  (await api.post<UserResponse>('/auth/register', input)).user;

export const logout = () => api.post<void>('/auth/logout');

export const updateProfile = async (input: UpdateProfileInput) =>
  (await api.patch<UserResponse>('/users/me', input)).user;

export const changePassword = async (input: ChangePasswordInput) =>
  (await api.post<UserResponse>('/users/me/password', input)).user;

export const deactivateAccount = (input: DeactivateAccountInput) =>
  api.post<void>('/users/me/deactivate', input);
