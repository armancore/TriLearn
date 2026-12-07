import { useCallback, useEffect } from 'react';

import { disconnectSocket } from '@/src/services/socket.service';
import { resetRefreshState } from '@/src/services/api';
import { login as loginRequest } from '@/src/services/auth.service';
import { useAuthStore } from '@/src/store/auth.store';
import { clearDownloadedFiles } from '@/src/utils/uploadFiles';
import { clearDeliveredNotifications } from '@/src/services/pushNotifications';
import { endSession } from '@/src/services/pendingSignOut';
import Toast from 'react-native-toast-message';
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

  const logout = useCallback(async () => {
    const session = useAuthStore.getState();
    // The sign-out is saved before the session is cleared, so one the server
    // never hears about, because the request failed or the app was closed
    // first, is retried on the next launch. If it cannot be saved, the
    // session stays until the server confirms.
    const outcome = await endSession(session, () => {
      clearSession();
      resetRefreshState();
      resetNotifications();
      disconnectSocket();
      void clearDownloadedFiles();
      void clearDeliveredNotifications();
    });
    if (outcome === 'queued') {
      Toast.show({
        type: 'info',
        text1: 'Signed out on this device',
        text2: 'TriLearn could not reach the server. It will end that session there once you are back online.',
        visibilityTime: 6000,
        autoHide: true,
      });
    } else if (outcome === 'kept') {
      Toast.show({
        type: 'error',
        text1: 'You are still signed in',
        text2: 'TriLearn could not reach the server or save the sign-out on this device. Check your connection and sign out again.',
        visibilityTime: 8000,
        autoHide: true,
      });
    }
    return outcome;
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
