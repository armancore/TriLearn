import { useCallback, useEffect } from 'react';

import { disconnectSocket } from '@/src/services/socket.service';
import { resetRefreshState } from '@/src/services/api';
import { login as loginRequest, logout as logoutRequest } from '@/src/services/auth.service';
import { useAuthStore } from '@/src/store/auth.store';
import { clearDownloadedFiles } from '@/src/utils/uploadFiles';
import { clearDeliveredNotifications } from '@/src/services/pushNotifications';
import { useNotificationsStore } from '@/src/store/notifications.store';
import type { LoginRequest } from '@/src/types/auth';

export const useAuth = () => {
  const user = useAuthStore((state) => state.user);
  const accessToken = useAuthStore((state) => state.accessToken);
  const refreshToken = useAuthStore((state) => state.refreshToken);
  const isHydrated = useAuthStore((state) => state.isHydrated);
  const setSession = useAuthStore((state) => state.setSession);
  const updateUser = useAuthStore((state) => state.updateUser);
  const clearSession = useAuthStore((state) => state.logout);
  const resetNotifications = useNotificationsStore((state) => state.reset);

  useEffect(() => {
    if (__DEV__ && isHydrated && !accessToken && !refreshToken) {
      resetRefreshState();
    }
  }, [accessToken, isHydrated, refreshToken]);

  const login = useCallback(
    async (payload: LoginRequest) => {
      resetRefreshState();
      const response = await loginRequest(payload);
      setSession({
        user: response.user,
        accessToken: response.accessToken,
        refreshToken: response.refreshToken,
      });
      resetRefreshState();
      return response;
    },
    [setSession],
  );

  const logout = useCallback(() => {
    const session = useAuthStore.getState();
    const revocation = logoutRequest(session.accessToken, session.refreshToken, session.pushToken);
    clearSession();
    resetRefreshState();
    resetNotifications();
    disconnectSocket();
    void clearDownloadedFiles();
    void clearDeliveredNotifications();
    return revocation.catch(() => {
      console.warn('Signed out locally, but server session revocation failed.');
    });
  }, [clearSession, resetNotifications]);

  return {
    user,
    accessToken,
    refreshToken,
    isHydrated,
    isAuthenticated: Boolean(accessToken && user),
    login,
    logout,
    updateUser,
  };
};
